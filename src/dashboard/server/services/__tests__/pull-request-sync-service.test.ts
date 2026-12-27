import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { PullRequestSnapshot } from '@overdeck/contracts';
import type { CheckRow } from '../../../../lib/ci/checks-rule.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { isDeliberate } from '../../../../lib/network/network-call.js';
import { BEFORE_AGGREGATES, BEFORE_CI, CANCELLED_CI, CI_QUEUED, FINISHED_CI } from '../../../../lib/ci/__tests__/check-rows.fixture.js';

// PAN-3822: the pull-request sync sweep links PRs to conversations by branch
// and keeps their snapshots fresh. Real temp overdeck.db; the forge listing and
// the git branch read are mocked.

const TEST_HOME = join(tmpdir(), `pr-sync-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;
process.env.HOME = TEST_HOME;

const REPO_PATH = join(TEST_HOME, 'projects', 'overdeck');
/** PAN-5791: a polyrepo project; its root is a wrapper directory, its repos are `web` and `infra`. */
const POLY_PATH = join(TEST_HOME, 'projects', 'botland');

const emitOnlyMock = vi.fn();
vi.mock('../../event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: emitOnlyMock })),
}));
vi.mock('../dashboard-poll-snapshots.js', () => ({
  getConversationLedgerCostsSnapshot: vi.fn(async () => []),
}));

const branchByCwd = new Map<string, string | null>();
/** Folders whose branch was read. */
const gitReads: string[] = [];
/** Cwds that are the primary checkout; every other cwd is a linked worktree. */
const primaryCheckoutCwds = new Set<string>();
vi.mock('../git-info.js', () => ({
  resolveConversationGitInfo: vi.fn(async (cwd: string) => {
    gitReads.push(cwd);
    return { branch: branchByCwd.get(cwd) ?? null, isWorktree: !primaryCheckoutCwds.has(cwd) };
  }),
}));

type Row = Record<string, unknown>;
/** The project's `gh pr list` answer; null = the read failed (rate limit, auth, network). */
let prRows: Row[] | null = [];
const listRepoPullRequestsMock = vi.fn(async (_projectPath: string) => prRows);
vi.mock('../../../../lib/overdeck/derived-issue-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/overdeck/derived-issue-state.js')>();
  return {
    ...actual,
    readRepoPullRequests: (projectPath: string) => listRepoPullRequestsMock(projectPath),
    listRepoPullRequests: async (projectPath: string) => (await listRepoPullRequestsMock(projectPath)) ?? [],
    forgeForProject: () => 'github' as const,
  };
});

vi.mock('../backend-inventory.js', () => ({
  getBackendPanes: async () => [],
  isBackendInventoryDegraded: () => false,
}));

const { createConversation, getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
const { setConversationsAutoSettleOnMerge } = await import('../../../../lib/overdeck/control-settings.js');
const {
  getConversationTriage,
  setAutoSettleOverride,
  settleConversation,
  snoozeConversation,
  unsettleConversation,
} = await import('../../../../lib/overdeck/conversation-triage-store.js');
const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const {
  linkConversationPullRequest,
  listConversationPullRequests,
  setPullRequestLinkSnapshot,
} = await import('../../../../lib/overdeck/conversation-pull-requests.js');
const { getEnrichedConversationList, invalidateConversationListEnrichmentCache } = await import('../../../../lib/overdeck/conversation-list.js');
const {
  PR_SYNC_BOOT_DELAY_MS,
  PR_SYNC_INTERVAL_MS,
  PR_SYNC_SLOW_INTERVAL_MS,
  WATCH_CONFIRM_BUDGET_MS,
  githubPullRequestKeyFromUrl,
  readPullRequestSnapshotNow,
  runPullRequestSyncOnce,
  snapshotFromGhRow,
  startPullRequestSyncService,
  stopPullRequestSyncService,
} = await import('../pull-request-sync-service.js');
const {
  addPullRequestWatch,
  listPullRequestWatches,
  _resetPullRequestWatchStoreForTests,
  _settlePullRequestWatchWritesForTests,
} = await import('../../../../lib/overdeck/pull-request-watches.js');
const { createChecksConfirmer } = await import('../pr-checks-confirm.js');
const { listWatchedPullRequestKeys, notifyPullRequestWatches } = await import('../pull-request-watch-notifier.js');

function pr(number: number, headRefName: string, extra: Row = {}): Row {
  return {
    number,
    url: `https://github.com/Eltmon/Overdeck/pull/${number}`,
    title: `PR ${number}`,
    state: 'OPEN',
    mergedAt: null,
    mergeable: 'MERGEABLE',
    headRefName,
    baseRefName: 'main',
    isDraft: false,
    reviewDecision: null,
    reviewRequests: [],
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    updatedAt: '2026-09-20T00:00:00Z',
    closedAt: null,
    author: { login: 'eltmon' },
    ...extra,
  };
}

let seq = 0;
function conversation(branch: string | null, opts: { name?: string; issueId?: string; primaryCheckout?: boolean; folderGone?: boolean } = {}): string {
  seq += 1;
  const name = opts.name ?? `pr-sync-conv-${seq}`;
  const cwd = opts.primaryCheckout ? REPO_PATH : join(REPO_PATH, `wt-${seq}`);
  if (!opts.folderGone) mkdirSync(cwd, { recursive: true });
  branchByCwd.set(cwd, branch);
  if (opts.primaryCheckout) primaryCheckoutCwds.add(cwd);
  createConversation({ name, tmuxSession: `conv-${name}`, cwd, issueId: opts.issueId, title: name });
  return name;
}

beforeAll(() => {
  mkdirSync(REPO_PATH, { recursive: true });
  writeFileSync(
    join(TEST_HOME, 'projects.yaml'),
    [
      'projects:', '  overdeck:', '    name: Overdeck', `    path: ${REPO_PATH}`,
      '  botland:', '    name: botland', `    path: ${POLY_PATH}`, '    github_repo: eltmon/bot-land',
      '    workspace:', '      type: polyrepo', '      default_branch: master', '      repos:',
      '        - name: web', '          path: web',
      '        - name: infra', '          path: infra', '          default_branch: main', '          pr_target: develop',
      '',
    ].join('\n'),
    'utf-8',
  );
});

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

beforeEach(() => {
  closeOverdeckDatabase();
  getOverdeckDatabase().exec('DELETE FROM conversation_pull_requests; DELETE FROM conversations;');
  branchByCwd.clear();
  gitReads.length = 0;
  primaryCheckoutCwds.clear();
  prRows = [];
  listRepoPullRequestsMock.mockClear();
  emitOnlyMock.mockClear();
});

afterEach(() => {
  stopPullRequestSyncService();
  vi.useRealTimers();
});

describe('githubPullRequestKeyFromUrl', () => {
  it('lower-cases host and repository and rebuilds the canonical URL', () => {
    expect(githubPullRequestKeyFromUrl('https://GitHub.com/Eltmon/Overdeck/pull/42/files?x=1')).toEqual({
      host: 'github.com', repository: 'eltmon/overdeck', number: 42, url: 'https://github.com/eltmon/overdeck/pull/42',
    });
    expect(githubPullRequestKeyFromUrl('https://github.com/eltmon/overdeck/issues/42')).toBeNull();
  });
});

describe('runPullRequestSyncOnce — branch detection', () => {
  it('links the PR whose head branch equals the conversation branch, and shows it on the list row', async () => {
    const name = conversation('feature/pan-1234');
    prRows = [pr(7, 'feature/pan-1234'), pr(8, 'feature/other')];

    const result = await runPullRequestSyncOnce();

    expect(result.inserted).toBe(1);
    const links = listConversationPullRequests(name);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      host: 'github.com', repository: 'eltmon/overdeck', number: 7, source: 'branch', dismissedAt: null,
      snapshot: expect.objectContaining({ state: 'open', title: 'PR 7', checks: 'green', author: 'eltmon' }),
    });
    expect(emitOnlyMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'conversation.pull_requests_changed',
      payload: expect.objectContaining({ conversationName: name, effective: expect.objectContaining({ number: 7 }) }),
    }));

    invalidateConversationListEnrichmentCache();
    const rows = await getEnrichedConversationList(50, 0) as Array<{ name: string; pullRequest: { number: number } | null }>;
    expect(rows.find((row) => row.name === name)?.pullRequest?.number).toBe(7);
  });

  it('never links a conversation on the default branch', async () => {
    const name = conversation('main');
    prRows = [pr(9, 'main')];

    await runPullRequestSyncOnce();

    expect(listConversationPullRequests(name)).toEqual([]);
  });

  it('links a live operator conversation in the primary checkout by its branch', async () => {
    const name = conversation('feature/pan-3822', { primaryCheckout: true });
    prRows = [pr(12, 'feature/pan-3822')];

    await runPullRequestSyncOnce(Date.now(), undefined, async () => new Set([`conv-${name}`]));

    expect(listConversationPullRequests(name).map((link) => link.number)).toEqual([12]);
  });

  it('does not link an operator conversation in the primary checkout whose pane is not live', async () => {
    const name = conversation('feature/pan-3823', { primaryCheckout: true });
    prRows = [pr(13, 'feature/pan-3823')];

    await runPullRequestSyncOnce(Date.now(), undefined, async () => new Set());

    expect(listConversationPullRequests(name)).toEqual([]);
  });

  it('skips primary-checkout operator matching when pane liveness is unknown', async () => {
    const name = conversation('feature/pan-3824', { primaryCheckout: true });
    prRows = [pr(14, 'feature/pan-3824')];

    await runPullRequestSyncOnce(Date.now(), undefined, async () => null);

    expect(listConversationPullRequests(name)).toEqual([]);
  });

  it('stays unlinked on the default branch in the primary checkout even when live', async () => {
    const name = conversation('main', { primaryCheckout: true });
    prRows = [pr(15, 'main')];

    await runPullRequestSyncOnce(Date.now(), undefined, async () => new Set([`conv-${name}`]));

    expect(listConversationPullRequests(name)).toEqual([]);
  });

  it('links an agent conversation by its cwd branch even outside a linked worktree', async () => {
    const name = conversation('feature/pan-66', { name: 'agent-pan-66', issueId: 'PAN-66', primaryCheckout: true });
    prRows = [pr(66, 'feature/pan-66')];

    await runPullRequestSyncOnce();

    expect(listConversationPullRequests(name).map((link) => link.number)).toEqual([66]);
  });

  it('falls back to feature/<issue> for an agent conversation whose cwd has no branch', async () => {
    const name = conversation(null, { name: 'agent-pan-55', issueId: 'PAN-55' });
    prRows = [pr(55, 'feature/pan-55')];

    await runPullRequestSyncOnce();

    expect(listConversationPullRequests(name).map((link) => link.number)).toEqual([55]);
  });

  it('does not re-add a dismissed branch link', async () => {
    const name = conversation('feature/pan-2');
    prRows = [pr(2, 'feature/pan-2')];
    await runPullRequestSyncOnce();
    getOverdeckDatabase().prepare('UPDATE conversation_pull_requests SET dismissed_at = ?').run(Date.now());
    emitOnlyMock.mockClear();

    const result = await runPullRequestSyncOnce();

    expect(result.inserted).toBe(0);
    expect(listConversationPullRequests(name)[0]?.dismissedAt).not.toBeNull();
    invalidateConversationListEnrichmentCache();
    const rows = await getEnrichedConversationList(50, 0) as Array<{ name: string; pullRequest: unknown }>;
    expect(rows.find((row) => row.name === name)?.pullRequest).toBeNull();
  });

  // FR-6: the sweep never deletes a link and never re-reads a merged
  // snapshot, so a merged branch link survives the checkout returning to the
  // default branch, and even the workspace directory being removed.
  it('keeps a merged branch link after the checkout returns to the default branch', async () => {
    const cwd = join(REPO_PATH, 'wt-fr6-merged');
    mkdirSync(cwd, { recursive: true });
    branchByCwd.set(cwd, 'feature/pan-12');
    createConversation({ name: 'fr6-merged', tmuxSession: 'conv-fr6-merged', cwd, title: 'fr6-merged' });
    prRows = [pr(12, 'feature/pan-12', { state: 'MERGED', mergedAt: '2026-09-20T00:00:00Z' })];

    await runPullRequestSyncOnce();
    expect(listConversationPullRequests('fr6-merged')[0]?.snapshot?.state).toBe('merged');

    branchByCwd.set(cwd, 'main');
    prRows = [];
    await runPullRequestSyncOnce();
    const afterReturn = listConversationPullRequests('fr6-merged');
    expect(afterReturn).toHaveLength(1);
    expect(afterReturn[0]?.dismissedAt).toBeNull();
    expect(afterReturn[0]?.snapshot?.state).toBe('merged');

    mkdirSync(cwd, { recursive: true });
    branchByCwd.set(cwd, null);
    await runPullRequestSyncOnce();
    const afterWorkspaceRemoved = listConversationPullRequests('fr6-merged');
    expect(afterWorkspaceRemoved).toHaveLength(1);
    expect(afterWorkspaceRemoved[0]?.snapshot?.state).toBe('merged');
  });
});

describe('runPullRequestSyncOnce — folders that are gone (PAN-7548)', () => {
  it('reads the branch only of folders that exist, and still links an agent by its issue', async () => {
    const here = conversation('feature/here');
    conversation('feature/old', { folderGone: true });
    const agent = conversation(null, { name: 'agent-pan-77', issueId: 'PAN-77', folderGone: true });
    prRows = [pr(1, 'feature/here'), pr(2, 'feature/old'), pr(3, 'feature/pan-77')];

    await runPullRequestSyncOnce();

    expect(gitReads).toHaveLength(1);
    expect(listConversationPullRequests(here).map((link) => link.number)).toEqual([1]);
    expect(listConversationPullRequests(agent).map((link) => link.number)).toEqual([3]);
  });

  it('reads the branch of a folder that was gone as soon as its pane is live', async () => {
    const back = conversation('feature/back', { folderGone: true });
    prRows = [pr(4, 'feature/back')];

    await runPullRequestSyncOnce(Date.now(), undefined, async () => new Set([`conv-${back}`]));

    expect(listConversationPullRequests(back).map((link) => link.number)).toEqual([4]);
  });

  it('still notices the merge of a pull request whose folder is gone, and settles the conversation', async () => {
    const name = conversation(null, { folderGone: true });
    linkConversationPullRequest(name, { host: 'github.com', repository: 'eltmon/overdeck', number: 5, url: 'https://github.com/eltmon/overdeck/pull/5' }, 'explicit');
    prRows = [pr(5, 'feature/x')];
    await runPullRequestSyncOnce();
    prRows = [pr(5, 'feature/x', { state: 'MERGED', mergedAt: '2026-09-21T00:00:00Z' })];
    await runPullRequestSyncOnce();

    expect(listConversationPullRequests(name)[0]?.snapshot?.state).toBe('merged');
    expect(getConversationTriage(name)?.settleReason).toBe('merge');
  });
});

describe('runPullRequestSyncOnce — polyrepo project (PAN-5791)', () => {
  function polyrepoConversation(branch: string, member = 'web'): string {
    seq += 1;
    const name = `pr-sync-poly-${seq}`;
    const cwd = join(POLY_PATH, 'workspaces', `feature-bot-${seq}`, member);
    mkdirSync(cwd, { recursive: true });
    branchByCwd.set(cwd, branch);
    createConversation({ name, tmuxSession: `conv-${name}`, cwd, title: name });
    return name;
  }

  afterEach(() => {
    listRepoPullRequestsMock.mockImplementation(async () => prRows);
  });

  it('reads each GitHub member repo, never the wrapper root, and links the member PR', async () => {
    const name = polyrepoConversation('feature/bot-7');
    listRepoPullRequestsMock.mockImplementation(async (repoPath: string) => (
      repoPath === join(POLY_PATH, 'infra') ? [pr(7, 'feature/bot-7')] : []
    ));

    const result = await runPullRequestSyncOnce();

    expect(listRepoPullRequestsMock.mock.calls.map(([repoPath]) => repoPath).sort())
      .toEqual([join(POLY_PATH, 'infra'), join(POLY_PATH, 'web')]);
    expect(result.inserted).toBe(1);
    expect(listConversationPullRequests(name)).toEqual([expect.objectContaining({ number: 7, source: 'branch' })]);
  });

  it('never links a conversation on a member\'s own default branch to another member\'s PR with that head', async () => {
    const onInfraDefault = polyrepoConversation('main', 'infra');
    const onInfraTarget = polyrepoConversation('develop', 'infra');
    const onProjectDefault = polyrepoConversation('master');
    listRepoPullRequestsMock.mockImplementation(async (repoPath: string) => (
      repoPath === join(POLY_PATH, 'web') ? [pr(70, 'main'), pr(71, 'master'), pr(72, 'develop')] : []
    ));

    const result = await runPullRequestSyncOnce();

    expect(result.inserted).toBe(0);
    expect(listConversationPullRequests(onInfraDefault)).toEqual([]);
    expect(listConversationPullRequests(onInfraTarget)).toEqual([]);
    expect(listConversationPullRequests(onProjectDefault)).toEqual([]);
  });

  it('one failed member read fails the project listing: nothing is linked and no gh pr view runs', async () => {
    const T0 = Date.parse('2026-09-24T00:00:00Z');
    const name = polyrepoConversation('feature/bot-8');
    linkConversationPullRequest(name, {
      host: 'github.com', repository: 'eltmon/bot-land', number: 908, url: 'https://github.com/eltmon/bot-land/pull/908',
    }, 'manual', T0);
    listRepoPullRequestsMock.mockImplementation(async (repoPath: string) => (
      repoPath === join(POLY_PATH, 'infra') ? null : [pr(8, 'feature/bot-8')]
    ));
    const read = vi.fn(async () => pr(908, 'feature/bot-8') as never);

    const result = await runPullRequestSyncOnce(T0, read);

    expect(result.inserted).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(listConversationPullRequests(name).map((link) => link.number)).toEqual([908]);
  });
});

describe('runPullRequestSyncOnce — snapshots', () => {
  it('reads each project listing once per sweep and updates both conversations sharing a PR', async () => {
    const a = conversation('feature/shared');
    const b = conversation('feature/shared');
    prRows = [pr(3, 'feature/shared')];
    await runPullRequestSyncOnce();
    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(1);
    emitOnlyMock.mockClear();

    prRows = [pr(3, 'feature/shared', { reviewDecision: 'CHANGES_REQUESTED', updatedAt: '2026-09-21T00:00:00Z' })];
    const result = await runPullRequestSyncOnce();

    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(2);
    expect(result.updated).toBe(2);
    expect(listConversationPullRequests(a)[0]?.snapshot?.reviewState).toBe('changes-requested');
    expect(listConversationPullRequests(b)[0]?.snapshot?.reviewState).toBe('changes-requested');
    expect(emitOnlyMock).toHaveBeenCalledTimes(2);
  });

  it('writes nothing and emits nothing when the PR did not change', async () => {
    conversation('feature/steady');
    prRows = [pr(4, 'feature/steady')];
    await runPullRequestSyncOnce(Date.parse('2026-09-22T00:00:00Z'));
    emitOnlyMock.mockClear();

    const result = await runPullRequestSyncOnce(Date.parse('2026-09-22T00:01:00Z'));

    expect(result).toEqual({ inserted: 0, updated: 0 });
    expect(emitOnlyMock).not.toHaveBeenCalled();
  });

  it('never rewrites a merged snapshot', async () => {
    const name = conversation('feature/done');
    prRows = [pr(5, 'feature/done', { state: 'MERGED', mergedAt: '2026-09-20T01:00:00Z' })];
    await runPullRequestSyncOnce();
    expect(listConversationPullRequests(name)[0]?.snapshot?.state).toBe('merged');

    prRows = [pr(5, 'feature/done', { state: 'MERGED', mergedAt: '2026-09-20T01:00:00Z', title: 'renamed' })];
    const result = await runPullRequestSyncOnce();

    expect(result.updated).toBe(0);
    expect(listConversationPullRequests(name)[0]?.snapshot?.title).toBe('PR 5');
  });

  it('carries a link\'s last observed checks forward for a merged row with no statusCheckRollup (PAN-5042)', async () => {
    const name = conversation('feature/checks-carry');
    prRows = [pr(60, 'feature/checks-carry', { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] })];
    await runPullRequestSyncOnce();
    expect(listConversationPullRequests(name)[0]?.snapshot).toEqual(
      expect.objectContaining({ state: 'open', checks: 'red' }),
    );

    // The closed listing never carries statusCheckRollup (PAN-5042); without
    // the link's previous snapshot, this would read as a bare 'green' guess.
    prRows = [pr(60, 'feature/checks-carry', {
      state: 'MERGED', mergedAt: '2026-09-25T00:00:00Z', statusCheckRollup: undefined,
    })];
    const result = await runPullRequestSyncOnce();

    expect(result.updated).toBe(1);
    expect(listConversationPullRequests(name)[0]?.snapshot).toEqual(
      expect.objectContaining({ state: 'merged', checks: 'red' }),
    );
  });

  it('a fresh branch-detected link for a merged row with no statusCheckRollup gets checks green (PAN-5042)', async () => {
    const name = conversation('feature/new-merged');
    prRows = [pr(61, 'feature/new-merged', {
      state: 'MERGED', mergedAt: '2026-09-25T00:00:00Z', statusCheckRollup: undefined,
    })];

    await runPullRequestSyncOnce();

    expect(listConversationPullRequests(name)[0]?.snapshot).toEqual(
      expect.objectContaining({ state: 'merged', checks: 'green' }),
    );
  });
});

describe('runPullRequestSyncOnce — slow lane, fallback, backoff (WI-4)', () => {
  const T0 = Date.parse('2026-09-24T00:00:00Z');
  const MINUTE = 60_000;
  const OUT_OF_PROJECT_CWD = join(TEST_HOME, 'elsewhere');

  function linkExplicitly(name: string, number: number): void {
    linkConversationPullRequest(name, {
      host: 'github.com', repository: 'eltmon/overdeck', number, url: `https://github.com/eltmon/overdeck/pull/${number}`,
    }, 'manual', T0);
  }

  it('re-reads a closed PR only every 15 minutes', async () => {
    const name = conversation('feature/closed');
    prRows = [pr(11, 'feature/closed', { state: 'CLOSED', closedAt: '2026-09-23T00:00:00Z' })];
    await runPullRequestSyncOnce(T0, async () => null);
    expect(listConversationPullRequests(name)[0]?.snapshot?.state).toBe('closed');

    prRows = [pr(11, 'feature/closed', { state: 'CLOSED', closedAt: '2026-09-23T00:00:00Z', title: 'renamed' })];
    expect((await runPullRequestSyncOnce(T0 + MINUTE, async () => null)).updated).toBe(0);
    expect((await runPullRequestSyncOnce(T0 + PR_SYNC_SLOW_INTERVAL_MS - 1, async () => null)).updated).toBe(0);
    expect((await runPullRequestSyncOnce(T0 + PR_SYNC_SLOW_INTERVAL_MS, async () => null)).updated).toBe(1);
    expect(listConversationPullRequests(name)[0]?.snapshot?.title).toBe('renamed');
  });

  it('does not read a stored closed PR that is not among the open ones, unless it was opened again (PAN-7420)', async () => {
    const open: number[] = [];
    const row = (number: number) => ({ key: { host: 'github.com', repository: 'eltmon/overdeck', number }, state: 'open', title: 'again' });
    let known = false;
    let merged = 0;
    const withdraw = setGitHubLocalState({
      openPullRequests: () => (known ? { value: open.map(row), confirmedAt: 0, restored: false } : null),
      pullRequest: (_: string, number: number) => (open.includes(number) || number === merged ? { value: { ...row(number), state: number === merged ? 'merged' : 'open' }, confirmedAt: 0, restored: false } : null),
    } as unknown as GitHubLocalState);
    try {
      const name = conversation(null);
      for (let number = 900; number < 916; number += 1) linkExplicitly(name, number);
      const read = vi.fn(async (key: { number: number }) => pr(key.number, 'feature/old', { state: 'CLOSED', closedAt: '2026-09-23T00:00:00Z' }) as never);
      await runPullRequestSyncOnce(T0, read);
      expect(read).toHaveBeenCalledTimes(16);
      known = true;
      await runPullRequestSyncOnce(T0 + 60 * MINUTE, read);
      expect(read).toHaveBeenCalledTimes(16);
      open.push(905);
      await runPullRequestSyncOnce(T0 + 120 * MINUTE, read);
      expect(read.mock.calls.slice(16).map(([key]) => key.number)).toEqual([905]);
      // Opened again and merged between two sweeps: the state holds it, so it is not taken for closed.
      merged = 907;
      await runPullRequestSyncOnce(T0 + 180 * MINUTE, read);
      expect(read.mock.calls.slice(17).map(([key]) => key.number)).toEqual([905, 907]);
    } finally {
      withdraw();
    }
  });

  it('reads a linked PR missing from the listing with one gh pr view per sweep, even when shared', async () => {
    const a = conversation('feature/a');
    const b = conversation('feature/b');
    linkExplicitly(a, 900);
    linkExplicitly(b, 900);
    prRows = [pr(1, 'feature/unrelated')];
    const read = vi.fn(async () => pr(900, 'feature/old', { title: 'Old PR beyond the listing' }) as never);

    const result = await runPullRequestSyncOnce(T0, read);

    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ repository: 'eltmon/overdeck', number: 900 }));
    expect(result.updated).toBe(2);
    expect(listConversationPullRequests(a)[0]?.snapshot?.title).toBe('Old PR beyond the listing');
    expect(emitOnlyMock).toHaveBeenCalledTimes(2);
  });

  it('refreshes links on a conversation outside every GitHub project through the fallback', async () => {
    branchByCwd.set(OUT_OF_PROJECT_CWD, null);
    createConversation({ name: 'outside', tmuxSession: 'conv-outside', cwd: OUT_OF_PROJECT_CWD, title: 'outside' });
    linkExplicitly('outside', 901);
    const read = vi.fn(async () => pr(901, 'x') as never);

    await runPullRequestSyncOnce(T0, read);

    expect(listRepoPullRequestsMock).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    expect(listConversationPullRequests('outside')[0]?.snapshot?.state).toBe('open');
  });

  it('skips a repository for 15 minutes after 3 failed reads in a row', async () => {
    const name = conversation('feature/flaky');
    linkExplicitly(name, 902);
    const read = vi.fn(async () => null);

    for (let sweep = 0; sweep < 3; sweep += 1) await runPullRequestSyncOnce(T0 + sweep * MINUTE, read);
    expect(read).toHaveBeenCalledTimes(3);

    await runPullRequestSyncOnce(T0 + 3 * MINUTE, read);
    await runPullRequestSyncOnce(T0 + 2 * MINUTE + PR_SYNC_SLOW_INTERVAL_MS - 1, read);
    expect(read).toHaveBeenCalledTimes(3);

    await runPullRequestSyncOnce(T0 + 2 * MINUTE + PR_SYNC_SLOW_INTERVAL_MS, read);
    expect(read).toHaveBeenCalledTimes(4);
    expect(listConversationPullRequests(name)[0]?.snapshot).toBeNull();
  });

  it('a failed listing does not cascade into one gh pr view per linked PR', async () => {
    const name = conversation('feature/limited');
    linkExplicitly(name, 905);
    prRows = null;
    const read = vi.fn(async () => pr(905, 'feature/limited') as never);

    await runPullRequestSyncOnce(T0, read);

    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(listConversationPullRequests(name)[0]?.snapshot).toBeNull();
  });

  it('an empty listing is not a failure', async () => {
    conversation('feature/no-prs-yet');
    prRows = [];

    for (let sweep = 0; sweep < 5; sweep += 1) await runPullRequestSyncOnce(T0 + sweep * MINUTE);

    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(5);
  });

  it('never reads the listing of a project with no branch to detect and no link due', async () => {
    const name = conversation('main');
    linkExplicitly(name, 906);
    setPullRequestLinkSnapshot({ host: 'github.com', repository: 'eltmon/overdeck', number: 906 }, {
      ...snapshotFromGhRow(pr(906, 'x', { state: 'MERGED', mergedAt: '2026-09-20T00:00:00Z' }) as never, '2026-09-20T00:00:00Z'),
    });
    prRows = [pr(906, 'x', { state: 'MERGED', mergedAt: '2026-09-20T00:00:00Z' })];

    await runPullRequestSyncOnce(T0);

    expect(listRepoPullRequestsMock).not.toHaveBeenCalled();
  });

  it('never reads a merged or dismissed link through the fallback', async () => {
    const name = conversation('feature/final');
    linkExplicitly(name, 903);
    linkExplicitly(name, 904);
    setPullRequestLinkSnapshot({ host: 'github.com', repository: 'eltmon/overdeck', number: 903 }, {
      ...snapshotFromGhRow(pr(903, 'x', { state: 'MERGED', mergedAt: '2026-09-20T00:00:00Z' }) as never, '2026-09-20T00:00:00Z'),
    });
    getOverdeckDatabase().prepare('UPDATE conversation_pull_requests SET dismissed_at = ? WHERE number = 904').run(T0);
    const read = vi.fn(async () => null);

    await runPullRequestSyncOnce(T0, read);

    expect(read).not.toHaveBeenCalled();
  });
});

describe('runPullRequestSyncOnce — auto-settle on merge (PAN-4653)', () => {
  const T0 = Date.parse('2026-09-24T00:00:00Z');
  const merged = (number: number, head: string) => pr(number, head, { state: 'MERGED', mergedAt: '2026-09-24T00:00:00Z' });
  type LivePanes = () => Promise<ReadonlySet<string> | null>;

  async function openThenMerge(
    branch: string,
    opts: { name?: string; issueId?: string; beforeMerge?: (name: string) => void; livePanes?: LivePanes } = {},
  ) {
    const name = conversation(branch, opts);
    prRows = [pr(20, branch)];
    await runPullRequestSyncOnce(T0, async () => null, opts.livePanes);
    opts.beforeMerge?.(name);
    prRows = [merged(20, branch)];
    await runPullRequestSyncOnce(T0 + 60_000, async () => null, opts.livePanes);
    return name;
  }

  function archivedAt(name: string): string | null {
    return getConversationByName(name)?.archivedAt ?? null;
  }

  function settledAt(name: string): string | null {
    return getConversationTriage(name)?.settledAt ?? null;
  }

  afterEach(() => {
    getOverdeckDatabase().prepare("DELETE FROM app_settings WHERE key = 'conversations.auto_settle_on_merge'").run();
  });

  it('is on by default: a merged PR settles the conversation with reason merge and never archives it', async () => {
    const name = await openThenMerge('feature/default-on');
    expect(listConversationPullRequests(name)[0]?.snapshot?.state).toBe('merged');
    expect(getConversationTriage(name)).toMatchObject({ settledAt: new Date(T0 + 60_000).toISOString(), settleReason: 'merge' });
    expect(archivedAt(name)).toBeNull();
  });

  it('settles with reason merge when the PR is closed without merging', async () => {
    const name = conversation('feature/closed');
    prRows = [pr(24, 'feature/closed')];
    await runPullRequestSyncOnce(T0, async () => null);
    prRows = [pr(24, 'feature/closed', { state: 'CLOSED', closedAt: '2026-09-24T00:00:30Z' })];
    await runPullRequestSyncOnce(T0 + 60_000, async () => null);
    expect(listConversationPullRequests(name)[0]?.snapshot?.state).toBe('closed');
    expect(getConversationTriage(name)?.settleReason).toBe('merge');
    expect(archivedAt(name)).toBeNull();
  });

  it('does not settle when the global setting is off', async () => {
    setConversationsAutoSettleOnMerge(false);
    const name = await openThenMerge('feature/global-off');
    expect(settledAt(name)).toBeNull();
  });

  it('override off beats the global setting on', async () => {
    const name = await openThenMerge('feature/override-off', { beforeMerge: (n) => setAutoSettleOverride(n, 'off') });
    expect(settledAt(name)).toBeNull();
  });

  it('override on beats the global setting off', async () => {
    setConversationsAutoSettleOnMerge(false);
    const name = await openThenMerge('feature/override-on', { beforeMerge: (n) => setAutoSettleOverride(n, 'on') });
    expect(getConversationTriage(name)?.settleReason).toBe('merge');
    expect(archivedAt(name)).toBeNull();
  });

  it('never settles an agent conversation, whatever its override', async () => {
    const name = await openThenMerge('feature/agent', {
      name: 'agent-pan-77',
      issueId: 'PAN-77',
      beforeMerge: (n) => setAutoSettleOverride(n, 'on'),
    });
    expect(settledAt(name)).toBeNull();
  });

  it('settles a conversation whose pane is live (liveness is not read)', async () => {
    const name = await openThenMerge('feature/live', { name: 'live-chat', livePanes: async () => new Set(['conv-live-chat']) });
    expect(getConversationTriage(name)?.settleReason).toBe('merge');
    expect(archivedAt(name)).toBeNull();
  });

  it('waits while another linked PR is still open', async () => {
    const name = conversation('feature/two');
    linkConversationPullRequest(name, {
      host: 'github.com', repository: 'eltmon/overdeck', number: 21, url: 'https://github.com/eltmon/overdeck/pull/21',
    }, 'manual', T0);
    prRows = [pr(20, 'feature/two'), pr(21, 'feature/other')];
    await runPullRequestSyncOnce(T0, async () => null);
    prRows = [merged(20, 'feature/two'), pr(21, 'feature/other')];
    await runPullRequestSyncOnce(T0 + 60_000, async () => null);
    expect(settledAt(name)).toBeNull();
  });

  it('does not settle on the first read of a PR that was already merged', async () => {
    const name = conversation('feature/late');
    linkConversationPullRequest(name, {
      host: 'github.com', repository: 'eltmon/overdeck', number: 22, url: 'https://github.com/eltmon/overdeck/pull/22',
    }, 'manual', T0);
    await runPullRequestSyncOnce(T0, async () => merged(22, 'feature/whatever') as never);
    expect(listConversationPullRequests(name)[0]?.snapshot?.state).toBe('merged');
    expect(settledAt(name)).toBeNull();
  });

  it('judges the open → merged transition per conversation when links share a PR', async () => {
    const watched = conversation('feature/shared-merge');
    prRows = [pr(23, 'feature/shared-merge')];
    await runPullRequestSyncOnce(T0, async () => null);
    expect(listConversationPullRequests(watched)[0]?.snapshot?.state).toBe('open');

    // A second conversation links the same PR before it was ever synced for it,
    // and sorts first (earlier linked_at), so a shared prior state would read null.
    const fresh = conversation(null);
    linkConversationPullRequest(fresh, {
      host: 'github.com', repository: 'eltmon/overdeck', number: 23, url: 'https://github.com/eltmon/overdeck/pull/23',
    }, 'manual', T0 - 3_600_000);
    getOverdeckDatabase().prepare("UPDATE conversation_pull_requests SET snapshot_json = NULL WHERE conversation_id = (SELECT id FROM conversations WHERE name = ?)").run(fresh);

    prRows = [merged(23, 'feature/shared-merge')];
    await runPullRequestSyncOnce(T0 + 60_000, async () => null);

    expect(settledAt(watched)).not.toBeNull();
    expect(settledAt(fresh)).toBeNull();
  });

  it('keeps an earlier manual settle and its reason', async () => {
    const name = await openThenMerge('feature/manual', { beforeMerge: (n) => settleConversation(n, 'manual', T0 - 1_000) });
    expect(getConversationTriage(name)).toMatchObject({ settledAt: new Date(T0 - 1_000).toISOString(), settleReason: 'manual' });
  });

  it('does not settle a conversation snoozed into the future and keeps its snooze', async () => {
    const until = T0 + 3_600_000;
    const name = await openThenMerge('feature/snoozed', { beforeMerge: (n) => snoozeConversation(n, until) });
    expect(getConversationTriage(name)).toMatchObject({ settledAt: null, snoozedUntil: new Date(until).toISOString() });
  });

  it('leaves a conversation unsettled by the operator alone on later sweeps', async () => {
    const name = await openThenMerge('feature/unsettled');
    expect(settledAt(name)).not.toBeNull();
    unsettleConversation(name);
    await runPullRequestSyncOnce(T0 + 120_000, async () => null);
    expect(listConversationPullRequests(name)[0]?.snapshot?.state).toBe('merged');
    expect(settledAt(name)).toBeNull();
  });
});

describe('startPullRequestSyncService — schedule', () => {
  // PAN-4943: the default watch pass does real file I/O (listWatchedPullRequestKeys
  // reads pr-watches.json); under fake timers that I/O can still be settling when
  // the next tick fires, leaving `running` true and skipping that tick. These
  // schedule tests care about the listing cadence, not the watch pass, so they
  // inject a no-op watch pass instead.
  const NOOP_WATCHES = { listKeys: async () => [], notify: async () => {} };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('first sweeps at boot +30s, then every 60s', async () => {
    conversation('feature/timed');
    prRows = [pr(6, 'feature/timed')];

    startPullRequestSyncService(NOOP_WATCHES);
    await vi.advanceTimersByTimeAsync(PR_SYNC_BOOT_DELAY_MS - 1);
    expect(listRepoPullRequestsMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PR_SYNC_INTERVAL_MS);
    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(2);

    stopPullRequestSyncService();
    await vi.advanceTimersByTimeAsync(PR_SYNC_INTERVAL_MS * 3);
    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(2);
  });

  it('backs a failing listing off for 15 minutes after 3 failures in a row, then retries', async () => {
    conversation('feature/rate-limited');
    prRows = null;

    startPullRequestSyncService(NOOP_WATCHES);
    await vi.advanceTimersByTimeAsync(PR_SYNC_BOOT_DELAY_MS + 2 * PR_SYNC_INTERVAL_MS);
    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(3);

    // The third failure started the backoff; sweeps inside the window skip the listing.
    await vi.advanceTimersByTimeAsync(PR_SYNC_SLOW_INTERVAL_MS - PR_SYNC_INTERVAL_MS);
    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(PR_SYNC_INTERVAL_MS);
    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(4);
  });
});

// PAN-4264 Work Item 10: during a user GraphQL quota pause the sweep is
// skipped and a paused (null) read never feeds the 3-strike backoff.
describe('runPullRequestSyncOnce — GitHub quota pause (PAN-4264)', () => {
  const T0 = Date.parse('2026-09-27T15:00:00Z');
  const MINUTE = 60_000;
  let quotaDir = '';

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { getGitHubQuotaDir } = await import('../../../../lib/github-quota/ledger.js');
    quotaDir = getGitHubQuotaDir();
  });

  afterEach(async () => {
    const { flushLedgerWrites } = await import('../../../../lib/github-quota/ledger.js');
    await flushLedgerWrites();
    rmSync(quotaDir, { recursive: true, force: true });
    listRepoPullRequestsMock.mockImplementation(async () => prRows);
  });

  async function pauseUserGraphql(): Promise<void> {
    const { recordGitHubRefusal } = await import('../../../../lib/github-quota/pause-gate.js');
    await recordGitHubRefusal({ pool: 'user', bucket: 'graphql', caller: 'pr-cache', refusal: { kind: 'secondary', retryAfterSec: 60 } });
  }

  it('skips the sweep during a pause without reading the listing or the fallback', async () => {
    const name = conversation('feature/paused');
    linkConversationPullRequest(name, {
      host: 'github.com', repository: 'eltmon/overdeck', number: 910, url: 'https://github.com/eltmon/overdeck/pull/910',
    }, 'manual', T0);
    await pauseUserGraphql();
    const read = vi.fn(async () => pr(910, 'feature/paused') as never);

    expect(await runPullRequestSyncOnce(Date.now(), read)).toEqual({ inserted: 0, updated: 0 });
    expect(listRepoPullRequestsMock).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('never counts a read that failed because a pause began mid-sweep', async () => {
    conversation('feature/paused-mid-sweep');
    // The listing read hits the limit: the pause starts and the read fails.
    listRepoPullRequestsMock.mockImplementation(async () => {
      await pauseUserGraphql();
      return null;
    });

    for (let sweep = 0; sweep < 3; sweep += 1) {
      await runPullRequestSyncOnce(Date.now(), async () => null);
      // Let the pause lapse so the next sweep runs.
      vi.setSystemTime(Date.now() + 2 * MINUTE);
    }
    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(3);

    // Three counted failures would back the project off for 15 minutes; none were counted.
    listRepoPullRequestsMock.mockImplementation(async () => []);
    await runPullRequestSyncOnce(Date.now(), async () => null);
    expect(listRepoPullRequestsMock).toHaveBeenCalledTimes(4);
  });
});

// PAN-4943 WI-5 (epic AC-14): every watched PR's snapshot comes from this
// pass's listing or fallback rows when covered, else one gh pr view under the
// same backoff as refreshUnlistedLinks; the notifier compares it with the
// watch's own baseline. Real watch store under TEST_HOME; fake notifier
// delivery deps so no messageAgent/handleConversationMessage call escapes.
describe('PR watch pass (PAN-4943 WI-5, epic AC-14)', () => {
  const T0 = Date.parse('2026-11-04T00:00:00Z');
  const deliverToAgent = vi.fn(async () => true);

  function watchDeps() {
    return {
      listKeys: listWatchedPullRequestKeys,
      notify: (snapshots: Parameters<typeof notifyPullRequestWatches>[0]) =>
        notifyPullRequestWatches(snapshots, {
          listActiveOwners: async () => new Set(['agent:agent-pan-1', 'agent:agent-pan-2']),
          deliverToAgent,
          deliverToConversation: async () => true,
        }),
    };
  }

  /** Captures the raw snapshots map `runWatchPass` hands to `notify`, bypassing the real notifier. */
  function capturingWatchDeps() {
    const seen: Array<ReadonlyMap<string, PullRequestSnapshot>> = [];
    return {
      listKeys: listWatchedPullRequestKeys,
      notify: async (snapshots: ReadonlyMap<string, PullRequestSnapshot>) => { seen.push(snapshots); },
      seen,
    };
  }

  function watch(number: number, last: { state: 'open' | 'merged' | 'closed'; checks: 'green' | 'red' | 'pending'; reviewState: string; mergeable: boolean | null }, agentId = 'agent-pan-1') {
    return addPullRequestWatch({
      agentId,
      agentKind: 'agent',
      key: { host: 'github.com', repository: 'eltmon/overdeck', number, url: `https://github.com/eltmon/overdeck/pull/${number}` },
      last: last as never,
    });
  }

  beforeEach(() => {
    _resetPullRequestWatchStoreForTests();
    rmSync(join(TEST_HOME, 'pr-watches.json'), { force: true });
    deliverToAgent.mockClear();
  });

  afterEach(async () => {
    await _settlePullRequestWatchWritesForTests();
  });

  it('AC-14: pending to red delivers once, nothing on repeat, and a merge ends the watch', async () => {
    conversation('feature/unrelated'); // gives the project a reason to list its PRs
    await watch(99, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: null });

    prRows = [pr(99, 'some-other-branch', { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] })];
    await runPullRequestSyncOnce(T0, async () => null, undefined, watchDeps());
    expect(deliverToAgent).toHaveBeenCalledTimes(1);
    expect(deliverToAgent).toHaveBeenCalledWith('agent-pan-1', expect.stringContaining('checks failed'), expect.any(String));

    await runPullRequestSyncOnce(T0 + 60_000, async () => null, undefined, watchDeps());
    expect(deliverToAgent).toHaveBeenCalledTimes(1);

    prRows = [pr(99, 'some-other-branch', { state: 'MERGED', mergedAt: '2026-11-04T00:02:00Z' })];
    await runPullRequestSyncOnce(T0 + 120_000, async () => null, undefined, watchDeps());
    expect(deliverToAgent).toHaveBeenCalledTimes(2);
    expect(deliverToAgent).toHaveBeenLastCalledWith('agent-pan-1', expect.stringContaining('The watch has ended.'), expect.any(String));
    expect(await listPullRequestWatches()).toEqual([]);
  });

  it('a push through to green: no notice until the CI run has finished on the head, then exactly one (PAN-6339)', async () => {
    conversation('feature/unrelated');
    await watch(99, { state: 'open', checks: 'green', reviewState: 'none', mergeable: true });
    let ciRun: Row | null = null;
    const ghApi = vi.fn(async (path: string) => (path.includes('/pulls/') ? { head: { sha: 'f2130dd978' } } : path.includes('/actions/runs')
      ? { workflow_runs: ciRun ? [ciRun] : [] }
      : { workflows: [{ path: '.github/workflows/ci.yml', state: 'active' }] }));
    const deps = { ...watchDeps(), confirmChecks: createChecksConfirmer(() => ghApi) };
    let at = T0;
    const sweep = async (checks: readonly CheckRow[], run: { status: string; conclusion: string | null } | null) => {
      ciRun = run && { id: 50543675642, path: '.github/workflows/ci.yml', ...run };
      prRows = [pr(99, 'some-other-branch', { headRefOid: 'f2130dd978', statusCheckRollup: checks })];
      vi.setSystemTime(at);
      await runPullRequestSyncOnce(at, async () => null, undefined, deps);
      at += 60_000;
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const running = { status: 'in_progress', conclusion: null };
      await sweep(BEFORE_CI, null);
      await sweep(CI_QUEUED, { status: 'queued', conclusion: null });
      await sweep(CANCELLED_CI, { status: 'completed', conclusion: 'cancelled' });
      await sweep(BEFORE_AGGREGATES, running);
      expect(deliverToAgent).not.toHaveBeenCalled();

      await sweep(FINISHED_CI, { status: 'completed', conclusion: 'success' });
      expect(deliverToAgent).toHaveBeenCalledTimes(1);
      expect(deliverToAgent).toHaveBeenCalledWith('agent-pan-1', expect.stringContaining('checks passed (was pending)'), expect.any(String));
      const reads = ghApi.mock.calls.length;
      await sweep(FINISHED_CI, { status: 'completed', conclusion: 'success' });
      expect(deliverToAgent).toHaveBeenCalledTimes(1);
      expect(ghApi).toHaveBeenCalledTimes(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for the last check before the message as somebody who waits, and never once everybody was told (PAN-7561, PAN-7641)', async () => {
    conversation('feature/unrelated');
    await watch(99, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: true });
    prRows = [pr(99, 'some-other-branch', { headRefOid: 'sha-a' })];
    const seen: boolean[] = [];
    const readPullRequest = vi.fn(async () => null);
    const deps = { ...watchDeps(), listKeys: listWatchedPullRequestKeys, confirmChecks: async (_key: unknown, _row: unknown, snapshot: never) => { seen.push(isDeliberate()); return { ...snapshot as object, checks: 'green' } as never; } };
    await runPullRequestSyncOnce(T0, readPullRequest, undefined, deps);
    expect(deliverToAgent).toHaveBeenCalledTimes(1);
    await runPullRequestSyncOnce(T0 + 60_000, readPullRequest, undefined, deps);
    expect(deliverToAgent).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([true]);
    // Told holds for one commit (PAN-7643). Nobody waits for the next one, so it is a look, once.
    prRows = [pr(99, 'some-other-branch', { headRefOid: 'sha-b' })];
    await runPullRequestSyncOnce(T0 + 120_000, readPullRequest, undefined, deps);
    await runPullRequestSyncOnce(T0 + 180_000, readPullRequest, undefined, deps);
    expect(seen).toEqual([true, false]);
    expect(deliverToAgent).toHaveBeenCalledTimes(1);
  });

  it('a slow confirmation of one watched PR does not hold back another PR\'s notice (PAN-6867)', async () => {
    conversation('feature/unrelated');
    for (const number of [97, 98, 99]) await watch(number, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: true });
    prRows = [pr(97, 'slow'), pr(98, 'quick'), pr(99, 'red', { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] })];
    let finish = () => {};
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    let asked = () => {};
    const allAsked = new Promise<void>((resolve) => { asked = resolve; });
    let count = 0;
    const deps = {
      ...watchDeps(),
      confirmChecks: async (key: { number: number }, _row: unknown, snapshot: PullRequestSnapshot) => {
        count += 1;
        if (count === 3) asked();
        if (key.number === 97) await finished;
        return snapshot;
      },
    };
    const notices = () => deliverToAgent.mock.calls.map((call) => String((call as unknown[])[1]));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sweep = runPullRequestSyncOnce(T0, async () => null, undefined, deps);
    // Reached only when the slow confirmation does not block the other two.
    await allAsked;
    await vi.advanceTimersByTimeAsync(WATCH_CONFIRM_BUDGET_MS);
    vi.useRealTimers();
    await sweep;
    expect(notices()).toHaveLength(2);
    expect(notices().find((text) => text.includes('#98'))).toContain('checks passed');
    expect(notices().find((text) => text.includes('#99'))).toContain('checks failed');

    finish();
    await runPullRequestSyncOnce(T0 + 60_000, async () => null, undefined, deps);
    expect(notices()).toHaveLength(3);
    expect(notices()[2]).toContain('#97: checks passed');
  });

  it('a last check that is cut off sends no second message to whoever was told (PAN-7624)', async () => {
    conversation('feature/unrelated');
    await watch(99, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: true });
    prRows = [pr(99, 'some-other-branch')];
    let answer = async () => {};
    const deps = { ...watchDeps(), confirmChecks: async (_key: unknown, _row: unknown, snapshot: PullRequestSnapshot) => { await answer(); return snapshot; } };
    await runPullRequestSyncOnce(T0, async () => null, undefined, deps);
    expect(deliverToAgent).toHaveBeenCalledTimes(1);

    // Somebody else begins to watch, so the check is made again.
    await watch(99, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: true }, 'agent-pan-2');
    let asked = () => {};
    const isAsked = new Promise<void>((resolve) => { asked = resolve; });
    answer = () => { asked(); return new Promise<void>(() => {}); };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cutOff = runPullRequestSyncOnce(T0 + 60_000, async () => null, undefined, deps);
    await isAsked;
    await vi.advanceTimersByTimeAsync(WATCH_CONFIRM_BUDGET_MS);
    vi.useRealTimers();
    await cutOff;

    answer = async () => {};
    await runPullRequestSyncOnce(T0 + 120_000, async () => null, undefined, deps);
    expect(deliverToAgent.mock.calls.map(([agentId]: unknown[]) => agentId)).toEqual(['agent-pan-1', 'agent-pan-2']);
  });

  it('the sweep leaves a watched PR that the local state holds alone, and hands on only the others (PAN-7624)', async () => {
    conversation('feature/unrelated');
    for (const number of [97, 98, 99]) await watch(number, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: true });
    prRows = [97, 98, 99].map((number) => pr(number, `branch-${number}`));
    const held = new Set([97]);
    const withdraw = setGitHubLocalState({
      openPullRequests: () => null,
      pullRequest: (_: string, number: number) => (held.has(number) ? { value: { key: { host: 'github.com', repository: 'eltmon/overdeck', number }, state: 'open' }, confirmedAt: 0, restored: false } : null),
    } as unknown as GitHubLocalState);
    try {
      const confirmed: number[] = [];
      const deps = {
        ...capturingWatchDeps(),
        // The state gets to know #98 while its last check runs.
        confirmChecks: async (key: { number: number }, _row: unknown, snapshot: PullRequestSnapshot) => { confirmed.push(key.number); held.add(98); return snapshot; },
      };
      await runPullRequestSyncOnce(T0, async () => null, undefined, deps);
      expect(confirmed).toEqual([98, 99]);
      expect([...deps.seen[0]!]).toEqual([['github.com/eltmon/overdeck#99', expect.objectContaining({ checks: 'green', syncedAt: new Date(T0).toISOString() })]]);
    } finally {
      withdraw();
    }
  });

  it('an empty watch store adds no extra readPullRequest call', async () => {
    conversation('feature/plain');
    prRows = [pr(1, 'feature/plain')];
    const read = vi.fn(async () => null);
    await runPullRequestSyncOnce(T0, read, undefined, watchDeps());
    expect(read).not.toHaveBeenCalled();
  });

  it('a watched key the listing covers makes no readPullRequest call', async () => {
    conversation('feature/unrelated');
    await watch(99, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: null });
    prRows = [pr(99, 'some-other-branch')];
    const read = vi.fn(async () => null);
    await runPullRequestSyncOnce(T0, read, undefined, watchDeps());
    expect(read).not.toHaveBeenCalled();
  });

  it('re-reads a watched PR the listing covered without statusCheckRollup, keeping the real checks (PAN-5042 ac1)', async () => {
    conversation('feature/unrelated');
    await watch(88, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: null });
    // The closed listing never carries statusCheckRollup (PAN-5042).
    prRows = [pr(88, 'some-other-branch', {
      state: 'MERGED', mergedAt: '2026-11-04T00:00:00Z', statusCheckRollup: undefined,
    })];
    const read = vi.fn(async () => pr(88, 'some-other-branch', {
      state: 'MERGED', mergedAt: '2026-11-04T00:00:00Z',
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }],
    }) as never);
    const deps = capturingWatchDeps();

    await runPullRequestSyncOnce(T0, read, undefined, deps);

    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ host: 'github.com', repository: 'eltmon/overdeck', number: 88 }));
    const snapshots = [...deps.seen[0]!.values()];
    expect(snapshots).toContainEqual(expect.objectContaining({ state: 'merged', checks: 'red' }));
  });

  it('drops an unobserved watched key from the notified snapshots when the re-read fails (PAN-5042 ac2)', async () => {
    conversation('feature/unrelated');
    await watch(89, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: null });
    prRows = [pr(89, 'some-other-branch', {
      state: 'MERGED', mergedAt: '2026-11-04T00:00:00Z', statusCheckRollup: undefined,
    })];
    const read = vi.fn(async () => null);
    const deps = capturingWatchDeps();

    await runPullRequestSyncOnce(T0, read, undefined, deps);

    expect(read).toHaveBeenCalledTimes(1);
    expect(deps.seen[0]!.has('github.com/eltmon/overdeck#89')).toBe(false);
  });

  it('an observed watched key (statusCheckRollup present) makes no re-read and notifies the listing snapshot (PAN-5042 ac3)', async () => {
    conversation('feature/unrelated');
    await watch(90, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: null });
    prRows = [pr(90, 'some-other-branch', { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] })];
    const read = vi.fn(async () => null);
    const deps = { ...capturingWatchDeps(), confirmChecks: async (_key: unknown, _row: unknown, snapshot: PullRequestSnapshot) => snapshot };

    await runPullRequestSyncOnce(T0, read, undefined, deps);

    expect(read).not.toHaveBeenCalled();
    expect(deps.seen[0]!.get('github.com/eltmon/overdeck#90')).toEqual(expect.objectContaining({ state: 'open', checks: 'green' }));
  });

  it('an uncovered watched key makes exactly one readPullRequest call per sweep', async () => {
    conversation('feature/unrelated');
    await watch(77, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: null });
    prRows = [pr(1, 'feature/unrelated')];
    const read = vi.fn(async () => pr(77, 'whatever') as never);
    await runPullRequestSyncOnce(T0, read, undefined, watchDeps());
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ host: 'github.com', repository: 'eltmon/overdeck', number: 77 }));
  });

  it('an uncovered watched key in a repository already backed off makes no read', async () => {
    const name = conversation('feature/flaky-watch');
    linkConversationPullRequest(name, {
      host: 'github.com', repository: 'eltmon/overdeck', number: 902, url: 'https://github.com/eltmon/overdeck/pull/902',
    }, 'manual', T0);
    const failingRead = vi.fn(async () => null);
    for (let sweep = 0; sweep < 3; sweep += 1) await runPullRequestSyncOnce(T0 + sweep * 60_000, failingRead, undefined, watchDeps());
    expect(failingRead).toHaveBeenCalledTimes(3);

    await watch(950, { state: 'open', checks: 'pending', reviewState: 'none', mergeable: null });
    const read = vi.fn(async () => pr(950, 'whatever') as never);
    await runPullRequestSyncOnce(T0 + 3 * 60_000, read, undefined, watchDeps());
    expect(read).not.toHaveBeenCalled();
  });

  it('readPullRequestSnapshotNow returns null when the read fails, and a snapshot from a successful read', async () => {
    await expect(readPullRequestSnapshotNow({ host: 'github.com', repository: 'eltmon/overdeck', number: 1 }, async () => null)).resolves.toBeNull();
    const snapshot = await readPullRequestSnapshotNow({ host: 'github.com', repository: 'eltmon/overdeck', number: 2 }, async () => pr(2, 'whatever') as never, T0);
    expect(snapshot?.state).toBe('open');
  });
});
