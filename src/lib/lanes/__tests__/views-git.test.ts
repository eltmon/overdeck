/**
 * PAN-6481 FR-3: without an injected `gitFacts`, lane views read git through
 * `readLaneGitFactsCached`, once per cwd, with the need the lane's activity
 * and report call for. Real conversations DB and stand-in store in a temp
 * OVERDECK_HOME; the enriched list and clock are injected and the git module
 * is mocked, so no git process runs.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_HOME = join(tmpdir(), `lane-views-git-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;
mkdirSync(TEST_HOME, { recursive: true });

const GIT = { branch: 'b', head: 'abc1234', ahead: 0, dirty: false };

vi.mock('../../overdeck/conversation-list.js', () => ({ getEnrichedConversationList: vi.fn(async () => []) }));
vi.mock('../git-facts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../git-facts.js')>()),
  readLaneGitFactsCached: vi.fn(async () => GIT),
}));

const { closeOverdeckDatabase } = await import('../../overdeck/infra.js');
const { archiveConversation, createConversation, markConversationEnded } = await import('../../overdeck/conversations.js');
const { writeWorkerReport } = await import('../../agents/worker/report.js');
const { writeRemoteLaneFacts, writeRemoteLaneMirror } = await import('../remote-lanes.js');
const { readLaneGitFactsCached } = await import('../git-facts.js');
const { __resetLaneViewsForTests, invalidateLaneViews, listLaneViews } = await import('../views.js');

const readGit = vi.mocked(readLaneGitFactsCached);

function root(name: string): void {
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, workspaceId: null });
}

function lane(name: string, parent: string, run: string, key: string, cwd = join(TEST_HOME, 'lanes', name)): void {
  createConversation({ name, tmuxSession: `conv-${name}`, cwd, workspaceId: null, parentName: parent, lane: { run, key, role: 'builder' } });
}

function deps(enriched: unknown[] = []) {
  return { enrichedList: vi.fn(async () => enriched), now: () => Date.now() };
}

/** The `need` each cwd was read with. */
function needsByCwd(): Record<string, string> {
  return Object.fromEntries(readGit.mock.calls.map(([input]) => [input.cwd, input.need]));
}

beforeEach(() => {
  __resetLaneViewsForTests();
  invalidateLaneViews();
  readGit.mockClear();
});

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

describe('listLaneViews git reads (PAN-6481 FR-3)', () => {
  it('reads a cwd shared by two builder rows once, and both views carry its facts (ac1)', async () => {
    root('share-root');
    const cwd = join(TEST_HOME, 'lanes', 'share-k');
    lane('share-a', 'share-root', 'share', 'k', cwd);
    lane('share-b', 'share-root', 'share', 'k', cwd);

    const views = await listLaneViews({ run: 'share' }, deps());
    expect(readGit).toHaveBeenCalledTimes(1);
    expect(readGit.mock.calls[0]?.[0].cwd).toBe(cwd);
    expect(views.map((view) => view.git)).toEqual([GIT, GIT]);
  });

  it('reads with need live for working or unreported idle lanes, settled otherwise; live wins on a shared cwd (ac2)', async () => {
    root('need-root');
    const shared = join(TEST_HOME, 'lanes', 'need-shared');
    lane('need-working', 'need-root', 'need', 'w', shared);
    lane('need-ended', 'need-root', 'need', 'e', shared);
    lane('need-idle', 'need-root', 'need', 'i');
    lane('need-idle-reported', 'need-root', 'need', 'r');
    lane('need-stopped', 'need-root', 'need', 's');
    markConversationEnded('need-ended');
    markConversationEnded('need-stopped');
    await writeWorkerReport('conv-need-idle-reported', { body: 'done' });
    const enriched = [
      { name: 'need-working', sessionAlive: true, isWorking: true },
      { name: 'need-idle', sessionAlive: true, isWorking: false, pendingInputCount: 0 },
      { name: 'need-idle-reported', sessionAlive: true, isWorking: false, pendingInputCount: 0 },
    ];

    const views = await listLaneViews({ run: 'need' }, deps(enriched));
    expect(Object.fromEntries(views.map((view) => [view.name, view.activity]))).toMatchObject({
      'need-working': 'working',
      'need-ended': 'stopped',
      'need-idle': 'idle',
      'need-idle-reported': 'idle',
      'need-stopped': 'stopped',
    });
    expect(readGit).toHaveBeenCalledTimes(4);
    expect(needsByCwd()).toEqual({
      [shared]: 'live',
      [join(TEST_HOME, 'lanes', 'need-idle')]: 'live',
      [join(TEST_HOME, 'lanes', 'need-idle-reported')]: 'settled',
      [join(TEST_HOME, 'lanes', 'need-stopped')]: 'settled',
    });
  });

  it('reads no git for an archived lane or a remote lane; a remote lane shows its mirror git (ac3)', async () => {
    root('skip-root');
    lane('skip-archived', 'skip-root', 'skip', 'a');
    archiveConversation('skip-archived');
    const mirrorGit = { branch: null, head: 'fed9876', ahead: null, dirty: true };
    await writeRemoteLaneFacts({
      v: 1, name: 'skip-remote', environmentId: 'env-fly', label: 'fly-abc', run: 'skip', key: 'r', role: 'builder', iteration: 1,
      parentName: 'skip-root', criticOfName: null, projectKey: 'lexerra', cwd: '/workspace/lanes/skip-r', branch: null, at: 'fed9876',
      model: 'claude-opus-5-5', harness: 'claude-code', effort: 'high', title: 'skip r · builder',
      createdAt: new Date().toISOString(),
    });
    await writeRemoteLaneMirror('skip-remote', {
      v: 1, state: 'running', activity: 'working', lastActivityAt: null, git: mirrorGit, costUsd: null, ownerArchived: false,
      lastSeq: 0, lastSeenAt: null, unreachableSince: null, lastAssistantMessage: null, spawnError: null,
    });

    const views = await listLaneViews({ run: 'skip' }, deps());
    const byName = Object.fromEntries(views.map((view) => [view.name, view]));
    expect(byName['skip-archived']).toMatchObject({ archived: true, git: null });
    expect(byName['skip-remote']).toMatchObject({ git: mirrorGit });
    expect(readGit).not.toHaveBeenCalled();
  });
});
