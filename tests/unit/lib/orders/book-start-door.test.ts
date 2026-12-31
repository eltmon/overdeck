/**
 * PAN-6944 release-start-door: the order book that holds an issue must release it before any start
 * door launches a plan or work agent (`bookStartRefusal` / `assertBookStartAllowed`).
 *
 * The book index, issue states and release-evidence reads are stubbed through the door's deps. The
 * CLI (`issueCommand`), HTTP (`spawnIssueAgentForRoute`) and reactive seams (`spawnRun`'s admission,
 * the autonomous work decision) run for real; the mock of `release-prereqs.js` only routes their
 * calls to the real door with the stubbed reads.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrderBook, OrderBookItem, ReleasePrereq } from '@overdeck/contracts';

import type { ActiveBookEntry, ActiveOrderBookIndex } from '../../../../src/lib/cloister/flywheel.js';
import type { BookStartDeps, ReleaseEvidenceResult } from '../../../../src/lib/orders/release-prereqs.js';
import type { BlockerLanding } from '../../../../src/lib/orders/blocker-landing.js';
import type { MergeLanding } from '../../../../src/lib/orders/merge-landing.js';
import type { OrderBookProgress, OrderIssueState } from '../../../../src/lib/orders/types.js';

const world = vi.hoisted(() => ({
  deps: {} as Record<string, unknown>,
  projectPath: { value: '' },
  spawnPanCommandDetached: vi.fn(),
  spawnAgent: vi.fn(),
}));

vi.mock('../../../../src/lib/orders/release-prereqs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/orders/release-prereqs.js')>();
  const bookStartRefusal: typeof actual.bookStartRefusal = (issueId, options = {}, deps = {}) =>
    actual.bookStartRefusal(issueId, options, { ...(world.deps as BookStartDeps), ...deps });
  return {
    ...actual,
    bookStartRefusal,
    assertBookStartAllowed: async (issueId: string, options: { role?: 'plan' | 'work' } = {}) => {
      const reason = await bookStartRefusal(issueId, options);
      if (reason) throw new actual.BookStartRefusedError(issueId.toUpperCase(), reason);
    },
  };
});

// ─── seams the CLI and HTTP doors pass through before the book check ─────────
vi.mock('../../../../src/lib/deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));
vi.mock('../../../../src/lib/state-auto-migrate.js', () => ({ requireAutomaticStateMigration: vi.fn() }));
vi.mock('../../../../src/lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
}));
vi.mock('../../../../src/lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/agents.js')>()),
  determineModel: () => 'claude-sonnet-4-6',
  getProviderAuthMode: async () => 'api',
  getAgentState: () => null,
  spawnAgent: world.spawnAgent,
}));
vi.mock('../../../../src/lib/work-agent-lifecycle.js', () => ({
  getWorkAgentLifecycleState: async () => ({ agentId: 'agent-svc-42', isRunning: false, isRunningButStuck: false, canStartFresh: true }),
  assertCanStartFresh: () => ({ canStartFresh: true }),
}));
vi.mock('../../../../src/lib/work-agent-conflicts.js', () => ({ describeConflictingWorkAgents: async () => null }));
vi.mock('../../../../src/lib/issue-project-path.js', () => ({ issueProjectPath: () => world.projectPath.value, issueProjectConfig: () => null }));
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
  resolveProjectFromIssueSync: () => null,
  getProjectSync: () => null,
}));
vi.mock('ora', () => {
  const spinner = { text: '', start: vi.fn(), succeed: vi.fn(), fail: vi.fn(), warn: vi.fn(), info: vi.fn() };
  spinner.start.mockReturnValue(spinner);
  return { default: () => spinner };
});
vi.mock('../../../../src/lib/planning/auto-spawn-consent.js', () => ({
  readAutoSpawnConsentHostOverride: async () => false,
  readAutoSpawnConsentWorkModel: async () => undefined,
  readAutoSpawnConsentWorkspaceLocation: async () => 'local',
}));
vi.mock('../../../../src/lib/cloister/cpu-pressure.js', () => ({ assessCpuPressure: async () => null }));
vi.mock('../../../../src/lib/codex/subscription-spawn-gate.js', () => ({ codexSubscriptionSpawnBlock: async () => null }));
vi.mock('../../../../src/lib/provider-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/provider-health.js')>()),
  validateProviderHealth: async () => undefined,
}));
vi.mock('../../../../src/lib/workspace-manager/setup-marker.js', () => ({ workspaceNeedsSetup: () => false }));
vi.mock('../../../../src/lib/remote/workspace-metadata.js', () => ({ loadWorkspaceMetadata: () => null }));
vi.mock('../../../../src/lib/tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tmux.js')>()),
  sessionExistsSync: () => false,
  sessionExists: () => Effect.succeed(false),
  killSession: () => Effect.void,
}));
vi.mock('../../../../src/dashboard/server/routes/agents/shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/dashboard/server/routes/agents/shared.js')>()),
  appendAgentLifecycleLog: async () => undefined,
  emitStartAgentPhase: vi.fn(),
  evaluateSpawnGuardrails: () => ({ blocked: false, requiresAcknowledgement: false, status: 200, warnings: [] }),
  getIssueDataService: () => ({ getIssues: () => [], patchIssue: vi.fn() }),
  invalidateAgentsCache: vi.fn(),
  spawnPanCommandDetached: world.spawnPanCommandDetached,
  updateRegistryForAgentStart: vi.fn(),
}));

const { bookStartRefusal, BookStartRefusedError } = await import('../../../../src/lib/orders/release-prereqs.js');
const { assertSpawnAdmitted } = await import('../../../../src/lib/agents/spawn-admission.js');
const { decideAutonomousWorkDispatch, gatherAutonomousWorkDispatchInput } = await import('../../../../src/lib/cloister/autonomous-work-dispatch.js');
const { issueCommand } = await import('../../../../src/cli/commands/start.js');
const { spawnIssueAgentForRoute } = await import('../../../../src/dashboard/server/routes/agents/spawn-issue.js');
const { resetAgentStartsInFlight } = await import('../../../../src/dashboard/server/routes/agents/spawn-helpers.js');
const { EventStoreService } = await import('../../../../src/dashboard/server/services/domain-services.js');
const { IssueLifecycle } = await import('../../../../src/dashboard/server/services/issue-lifecycle.js');
const { ReadModelService } = await import('../../../../src/dashboard/server/read-model.js');

const LIB_RELEASE: ReleasePrereq = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
const WAITING = 'Waiting for library tag v2.4.0';
const SATISFIED: ReleaseEvidenceResult = {
  state: 'satisfied',
  evidence: { ...LIB_RELEASE, object: 'a'.repeat(40), commit: 'b'.repeat(40) },
};

function item(issue: string, extra: Partial<OrderBookItem> = {}): OrderBookItem {
  return { issue, lane: 'A', order: 0, prereqs: [], reVerify: false, addedAt: '2026-12-01T00:00:00Z', addedBy: 'test', ...extra };
}

function libraryBook(options: { posture?: 'open' | 'drain'; svc?: Partial<OrderBookItem>; laneAConcurrency?: number } = {}): OrderBook {
  return {
    id: 'library-rollout',
    name: 'Library rollout',
    status: 'running',
    settings: { laneAConcurrency: options.laneAConcurrency ?? 2, posture: options.posture ?? 'open' },
    items: [
      item('LIB-7', { order: 0 }),
      item('SVC-42', { order: 1, prereqs: ['LIB-7'], releasePrereqs: [LIB_RELEASE], ...options.svc }),
    ],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  };
}

function progressOf(book: OrderBook, terminal: Record<string, boolean>): OrderBookProgress {
  return {
    bookId: book.id,
    total: book.items.length,
    landed: 0,
    drained: false,
    items: book.items.map((entry) => ({
      issue: entry.issue,
      lane: entry.lane,
      order: entry.order,
      closed: terminal[entry.issue] === true,
      parked: false,
      terminal: terminal[entry.issue] === true,
    })),
  };
}

function indexOf(entries: ActiveBookEntry[], unreadable: ActiveOrderBookIndex['unreadable'] = []): ActiveOrderBookIndex {
  const byIssue = new Map<string, ActiveBookEntry[]>();
  for (const entry of entries) byIssue.set(entry.item.issue.toUpperCase(), [...(byIssue.get(entry.item.issue.toUpperCase()) ?? []), entry]);
  return { byIssue, unreadable };
}

function held(book: OrderBook, terminal: Record<string, boolean> = { 'LIB-7': true }, owner = 'library'): ActiveBookEntry[] {
  const progress = progressOf(book, terminal);
  return book.items.map((entry) => ({ owner, panDir: `/projects/${owner}/.pan`, book, item: entry, progress }));
}

const readEvidence = vi.fn<NonNullable<BookStartDeps['readEvidence']>>();
const readMerge = vi.fn<NonNullable<BookStartDeps['readMerge']>>();
const readIssue = vi.fn<NonNullable<BookStartDeps['readIssue']>>();
const blockerLandings = vi.fn<NonNullable<BookStartDeps['blockerLandings']>>();

/** The live tracker row the door reads for a prerequisite its cache calls open. */
function liveRow(issue: string, extra: Partial<OrderIssueState> = {}): OrderIssueState {
  return { issue, open: true, parked: false, ...extra };
}

/** Issue states the door reads (it recomputes the book's progress from them): closed issues and open ones. */
function lookupOf(closed: readonly string[], open: readonly string[] = ['SVC-42']): NonNullable<BookStartDeps['issueLookup']> {
  const known = new Map<string, { issue: string; open: boolean; parked: boolean }>([
    ...open.map((issue) => [issue, { issue, open: true, parked: false }] as const),
    ...closed.map((issue) => [issue, { issue, open: false, parked: false }] as const),
  ]);
  return (ids) => new Map(ids.flatMap((id) => (known.has(id.toUpperCase()) ? [[id.toUpperCase(), known.get(id.toUpperCase())!] as const] : [])));
}

function useWorld(index: ActiveOrderBookIndex | (() => Promise<ActiveOrderBookIndex>), extra: Partial<BookStartDeps> = {}): void {
  world.deps = {
    index: typeof index === 'function' ? index : async () => index,
    issueLookup: lookupOf(['LIB-7']),
    readEvidence,
    readMerge,
    readIssue,
    blockerLandings,
    started: () => false,
    ...extra,
  } satisfies BookStartDeps;
}

beforeEach(() => {
  readEvidence.mockReset().mockResolvedValue({ state: 'waiting', reason: 'refs/tags/v2.4.0 is not on origin yet' });
  readMerge.mockReset().mockResolvedValue(null);
  blockerLandings.mockReset().mockResolvedValue(new Map());
  readIssue.mockReset().mockImplementation(async (id) => liveRow(id));
  useWorld(indexOf(held(libraryBook())));
});

describe('bookStartRefusal', () => {
  it('refuses a book item whose release tag is missing, after its producer merged', async () => {
    const reason = await bookStartRefusal('svc-42');
    expect(reason).toContain(WAITING);
    expect(reason).toContain('order book library-rollout of library');
    expect(readEvidence).toHaveBeenCalledWith(LIB_RELEASE, { producerParked: false });
  });

  it('passes once the tag holds the merged change', async () => {
    readEvidence.mockResolvedValue(SATISFIED);
    expect(await bookStartRefusal('SVC-42')).toBeNull();
  });

  it('pins a book wait at the work start once the home exists, and refuses a tag that moved since', async () => {
    const home = mkdtempSync(join(tmpdir(), 'book-receipt-'));
    try {
      useWorld(indexOf(held(libraryBook())), { receipts: { workspacePath: () => home } });
      readEvidence.mockResolvedValue(SATISFIED);
      expect(await bookStartRefusal('SVC-42', { role: 'work' })).toBeNull();
      const pinned = readFileSync(join(home, '.overdeck', 'pipeline.jsonl'), 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
      expect(pinned.filter((entry) => entry.type === 'release.accepted').map((entry) => entry.data.receipt)).toEqual([
        { version: 1, issue: 'SVC-42', revision: 'book:library/library-rollout', evidence: [SATISFIED.state === 'satisfied' ? SATISFIED.evidence : null] },
      ]);

      readEvidence.mockImplementation(async (_prereq, opts) => (opts.pinned ? { state: 'refused', reason: `tag v2.4.0 moved from ${opts.pinned.object}` } : SATISFIED));
      const reason = await bookStartRefusal('SVC-42', { role: 'work' });
      expect(reason).toContain('tag v2.4.0 moved from ' + 'a'.repeat(40));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('checks a book wait for a dry run without a fetch and without a receipt (PAN-8202)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'book-receipt-'));
    try {
      useWorld(indexOf(held(libraryBook())), { receipts: { workspacePath: () => home } });
      expect(await bookStartRefusal('SVC-42', { readOnly: true })).toContain('Waiting for library tag v2.4.0');
      readEvidence.mockResolvedValue(SATISFIED);
      expect(await bookStartRefusal('SVC-42', { readOnly: true })).toBeNull();
      expect(readEvidence).toHaveBeenLastCalledWith(LIB_RELEASE, { producerParked: false, noFetch: true });
      expect(readdirSync(home)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  describe('a spanning prerequisite', () => {
    let home: string;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 'door-spanning-'));
      vi.stubEnv('OVERDECK_HOME', home);
      mkdirSync(join(home, 'issue-members'), { recursive: true });
      const member = (key: string) => ({ key, repository: `github:acme/${key}`, defaultBranch: 'main', baseSha: 'a'.repeat(40), targetBranch: 'main', state: 'ready' });
      writeFileSync(join(home, 'issue-members', 'svc-42.json'), JSON.stringify({ version: 1, issue: 'SVC-42', home: 'service', members: [member('service'), member('deploy')] }));
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });

    function spanningBook(items: OrderBookItem[]): OrderBook {
      return { ...libraryBook(), id: 'b1', items };
    }

    it('dependent of a merged spanning issue starts', async () => {
      const book = spanningBook([item('SVC-42'), item('SVC-43', { order: 1, prereqs: ['SVC-42'] })]);
      useWorld(indexOf(held(book, { 'SVC-42': true }, 'service')), {
        issueLookup: lookupOf(['SVC-42'], ['SVC-43']),
        readLandings: async () => new Map([['SVC-42', true]]),
      });
      expect(await bookStartRefusal('SVC-43', { role: 'work' })).toBeNull();
    });

    it('early-closed external spanning prerequisite refuses', async () => {
      const book = spanningBook([item('SVC-43', { prereqs: ['SVC-42'] })]);
      useWorld(indexOf(held(book, {}, 'service')), {
        issueLookup: lookupOf(['SVC-42'], ['SVC-43']),
        readLandings: async () => new Map(),
      });
      expect(await bookStartRefusal('SVC-43', { role: 'work' })).toContain('prerequisite SVC-42');
    });
  });

  it('refuses an unmet ordinary prerequisite, from fresh issue states', async () => {
    // The index's progress says LIB-7 landed; the fresh state says it is open again.
    useWorld(indexOf(held(libraryBook())), { issueLookup: lookupOf([], ['LIB-7', 'SVC-42']) });
    expect(await bookStartRefusal('SVC-42')).toContain(
      'prerequisite LIB-7 is still open in its tracker, which must close it first, and is not parked',
    );
  });

  it('refuses with a read error, never a wait, when a prerequisite state cannot be read', async () => {
    useWorld(indexOf(held(libraryBook())), { issueLookup: lookupOf([]) });
    const reason = await bookStartRefusal('SVC-42');
    expect(reason).toContain('the state of LIB-7 cannot be read');
    expect(reason).not.toContain('Waiting for');
  });

  it('refuses a held issue when this process has no issue store, after trying to load it', async () => {
    const prepareIssueStore = vi.fn(async () => undefined);
    world.deps = { index: async () => indexOf(held(libraryBook())), readEvidence, started: () => false, prepareIssueStore };
    expect(await bookStartRefusal('SVC-42')).toContain('cannot be read in this process');
    expect(prepareIssueStore).toHaveBeenCalledTimes(1);
    // An issue no book holds never loads the store.
    prepareIssueStore.mockClear();
    expect(await bookStartRefusal('PAN-1')).toBeNull();
    expect(prepareIssueStore).not.toHaveBeenCalled();
  });

  it('assertBookStartAllowed throws the typed refusal', async () => {
    const actual = await vi.importActual<typeof import('../../../../src/lib/orders/release-prereqs.js')>('../../../../src/lib/orders/release-prereqs.js');
    const deps = world.deps as BookStartDeps;
    await expect(actual.assertBookStartAllowed('svc-42', {}, deps)).rejects.toBeInstanceOf(actual.BookStartRefusedError);
    await expect(actual.assertBookStartAllowed('SVC-42', {}, deps)).rejects.toMatchObject({ issueId: 'SVC-42', code: 'book-start-refused' });
    readEvidence.mockResolvedValue(SATISFIED);
    await expect(actual.assertBookStartAllowed('SVC-42', {}, deps)).resolves.toBeUndefined();
  });

  it('passes an issue that no current book holds, and a relaunch of a started issue', async () => {
    expect(await bookStartRefusal('PAN-1')).toBeNull();
    useWorld(indexOf(held(libraryBook())), { started: (id) => id === 'SVC-42' });
    expect(await bookStartRefusal('SVC-42')).toBeNull();
    expect(readEvidence).not.toHaveBeenCalled();
  });

  it('refuses when the eligibility read fails: an unreadable book, index or tag', async () => {
    useWorld(indexOf([], [{ owner: 'library', reason: 'Order book index references missing book x' }]));
    expect(await bookStartRefusal('SVC-42')).toContain('the order books of library (Order book index references missing book x) cannot be read');

    useWorld(async () => { throw new Error('index exploded'); });
    expect(await bookStartRefusal('SVC-42')).toContain('its order-book eligibility cannot be read: index exploded');

    useWorld(indexOf(held(libraryBook())));
    readEvidence.mockRejectedValue(new Error('ls-remote timed out'));
    expect(await bookStartRefusal('SVC-42')).toContain('Cannot read library tags: ls-remote timed out');
  });

  it('refuses an issue that two current books hold', async () => {
    useWorld(indexOf([...held(libraryBook()), ...held(libraryBook(), { 'LIB-7': true }, 'service')]));
    expect(await bookStartRefusal('SVC-42')).toContain('more than one active order book holds it (library/library-rollout, service/library-rollout)');
  });

  it('reads a prerequisite outside the book from the issue states', async () => {
    const book = libraryBook({ svc: { prereqs: ['OPS-3'], releasePrereqs: [] } });
    useWorld(indexOf(held(book)), { issueLookup: lookupOf(['LIB-7'], ['OPS-3', 'SVC-42']) });
    expect(await bookStartRefusal('SVC-42')).toContain('prerequisite OPS-3 is still open in its tracker');
    useWorld(indexOf(held(book)), { issueLookup: lookupOf(['LIB-7', 'OPS-3']) });
    expect(await bookStartRefusal('SVC-42')).toBeNull();
  });

  it('does not count lane occupancy, so the issue never holds a slot against itself', async () => {
    readEvidence.mockResolvedValue(SATISFIED);
    useWorld(indexOf(held(libraryBook({ laneAConcurrency: 1 }))));
    expect(await bookStartRefusal('SVC-42')).toBeNull();
  });

  it('lets planning do a pending PRD re-verification but refuses the work start', async () => {
    readEvidence.mockResolvedValue(SATISFIED);
    useWorld(indexOf(held(libraryBook({ svc: { reVerify: true } }))));
    expect(await bookStartRefusal('SVC-42', { role: 'plan' })).toBeNull();
    expect(await bookStartRefusal('SVC-42', { role: 'work' })).toContain('until its PRD has been re-verified');
  });
});

describe('a merged prerequisite (PAN-7353)', () => {
  const inBook = () => libraryBook({ svc: { releasePrereqs: [] } });
  const MERGED: MergeLanding = { state: 'merged', number: 5 };

  /** LIB-7 is open in the cached tracker rows. */
  function useOpenPrerequisite(book: OrderBook = inBook()): void {
    useWorld(indexOf(held(book, {})), { issueLookup: lookupOf([], ['LIB-7', 'SVC-42']) });
  }

  const land = (landing: BlockerLanding | null) => blockerLandings.mockImplementation(async (ids) => new Map(landing ? ids.map((id) => [id, landing]) : []));

  beforeEach(() => {
    readMerge.mockResolvedValue(MERGED);
    land({ state: 'landed' });
    useOpenPrerequisite();
  });

  it('starts the dependent of a merged, open prerequisite in the book', async () => {
    expect(await bookStartRefusal('SVC-42', { role: 'work' })).toBeNull();
    expect(readIssue).toHaveBeenCalledWith('LIB-7');
    expect(readMerge).toHaveBeenCalledWith('LIB-7');
  });

  it('starts the dependent of a merged, open prerequisite outside the book', async () => {
    const book = libraryBook({ svc: { prereqs: ['OPS-3'], releasePrereqs: [] } });
    useWorld(indexOf(held(book, {})), { issueLookup: lookupOf([], ['LIB-7', 'OPS-3', 'SVC-42']) });
    expect(await bookStartRefusal('SVC-42', { role: 'work' })).toBeNull();
  });

  it.each<[string, MergeLanding | null, string]>([
    ['not merged', { state: 'not-merged', sourceBranch: 'feature/lib-7', defaultBranch: 'main' },
      'is not merged yet (no merged pull request from feature/lib-7 into main) and is not parked'],
    ['an open pull request', { state: 'open-pr', number: 9 },
      'is not merged yet (pull request #9 is open) and is not parked'],
    ['a merged and another open pull request', { state: 'open-pr', number: 9, mergedNumber: 5 },
      'is not finished (pull request #5 is merged, but #9 is still open) and is not parked'],
    ['a failed merge read', { state: 'unreadable', reason: 'gh: HTTP 504' },
      'could not be checked (gh: HTTP 504) and is not parked'],
    ['several repositories', null,
      'is still open in its tracker, which must close it first, and is not parked'],
  ])('refuses and names what is missing: %s', async (_case, merge, text) => {
    readMerge.mockResolvedValue(merge);
    land(null);
    expect(await bookStartRefusal('SVC-42')).toContain(`prerequisite LIB-7 ${text}`);
  });

  it('goes from waiting to started with the landing of the prerequisite (PAN-8314)', async () => {
    land(null);
    expect(await bookStartRefusal('SVC-42')).toContain('prerequisite LIB-7 is merged, but Overdeck does not know yet whether main is green for it');
    land({ state: 'main-checking' });
    expect(await bookStartRefusal('SVC-42')).toContain('prerequisite LIB-7 is not ready: LIB-7 is merged and main is being checked');
    land({ state: 'landed' });
    expect(await bookStartRefusal('SVC-42')).toBeNull();
  });

  it('starts on the merge alone on GitLab, without a landing (PAN-8314)', async () => {
    useWorld(indexOf(held(inBook(), {})), { issueLookup: lookupOf([], ['LIB-7', 'SVC-42']), releasesOnMerge: () => true });
    expect(await bookStartRefusal('SVC-42')).toBeNull();
    expect(blockerLandings).not.toHaveBeenCalled();
    readMerge.mockResolvedValue({ state: 'open-pr', number: 9, mergedNumber: 5 });
    expect(await bookStartRefusal('SVC-42')).toContain('#9 is still open');
  });

  it('follows the landing when another branch finished the issue, but not over an open pull request or a failed read (PAN-8314)', async () => {
    readMerge.mockResolvedValue({ state: 'not-merged', sourceBranch: 'feature/lib-7', defaultBranch: 'main' });
    expect(await bookStartRefusal('SVC-42')).toBeNull();
    readMerge.mockResolvedValue({ state: 'open-pr', number: 9 });
    expect(await bookStartRefusal('SVC-42')).toContain('pull request #9 is open');
    readMerge.mockResolvedValue({ state: 'unreadable', reason: 'gh: HTTP 504' });
    expect(await bookStartRefusal('SVC-42')).toContain('gh: HTTP 504');
  });

  it('refuses when the merge read rejects', async () => {
    readMerge.mockRejectedValue(new Error('spawn gh ENOENT'));
    expect(await bookStartRefusal('SVC-42')).toContain('prerequisite LIB-7 could not be checked (spawn gh ENOENT)');
  });

  it.each([
    ['gives no answer', () => readIssue.mockResolvedValue(null)],
    ['rejects', () => readIssue.mockRejectedValue(new Error('tracker down'))],
  ])('refuses when the live tracker read %s', async (_case, arrange) => {
    arrange();
    expect(await bookStartRefusal('SVC-42'))
      .toContain('prerequisite LIB-7 could not be checked (its tracker did not answer) and is not parked');
    expect(readMerge).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<OrderIssueState>, string]>([
    ['an epic', { epic: true }, 'is an open epic, which lands when its issue is closed, and is not parked'],
    ['reopened after its close-out', { closedOut: true }, 'was reopened after its close-out and is not parked'],
  ])('refuses a cached ordinary row the tracker shows as %s, without a merge read', async (_case, flags, text) => {
    readIssue.mockImplementation(async (id) => liveRow(id, flags));
    expect(await bookStartRefusal('SVC-42')).toContain(`prerequisite LIB-7 ${text}`);
    expect(readMerge).not.toHaveBeenCalled();
  });

  it('starts when the tracker reports a cached open prerequisite closed', async () => {
    readIssue.mockImplementation(async (id) => liveRow(id, { open: false }));
    expect(await bookStartRefusal('SVC-42')).toBeNull();
    expect(readMerge).not.toHaveBeenCalled();
  });

  it('starts when the tracker reports a cached open prerequisite parked', async () => {
    readIssue.mockImplementation(async (id) => liveRow(id, { parked: true }));
    expect(await bookStartRefusal('SVC-42')).toBeNull();
    expect(readMerge).not.toHaveBeenCalled();
  });

  it('refuses a spanning prerequisite the tracker reports closed without its full merge proof', async () => {
    const home = mkdtempSync(join(tmpdir(), 'door-live-spanning-'));
    vi.stubEnv('OVERDECK_HOME', home);
    try {
      mkdirSync(join(home, 'issue-members'), { recursive: true });
      const member = (key: string) => ({ key, repository: `github:acme/${key}`, defaultBranch: 'main', baseSha: 'a'.repeat(40), targetBranch: 'main', state: 'ready' });
      writeFileSync(join(home, 'issue-members', 'lib-7.json'), JSON.stringify({ version: 1, issue: 'LIB-7', home: 'library', members: [member('library'), member('deploy')] }));
      readIssue.mockImplementation(async (id) => liveRow(id, { open: false }));
      useWorld(indexOf(held(inBook(), {})), {
        issueLookup: lookupOf([], ['LIB-7', 'SVC-42']),
        readLandings: async (ids, lookup) => new Map(lookup!(ids).get('LIB-7')?.open === false ? [['LIB-7', false]] : []),
      });
      expect(await bookStartRefusal('SVC-42'))
        .toContain('prerequisite LIB-7 is closed, but not every pull request of its member projects is merged');
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('releases the autonomous work start although the snapshot row is not terminal', async () => {
    world.projectPath.value = mkdtempSync(join(tmpdir(), 'pan-7353-door-'));
    try {
      readEvidence.mockResolvedValue(SATISFIED);
      useOpenPrerequisite(libraryBook());
      expect(await reactiveWorkDecision()).toMatchObject({ allow: true, releaseSource: 'released-label' });
    } finally {
      rmSync(world.projectPath.value, { recursive: true, force: true });
    }
  });

  it('refuses the autonomous work start for an open in-book epic, without a merge read', async () => {
    world.projectPath.value = mkdtempSync(join(tmpdir(), 'pan-7353-door-'));
    try {
      readIssue.mockImplementation(async (id) => liveRow(id, { epic: true }));
      const decision = await reactiveWorkDecision();
      expect(decision).toMatchObject({ allow: false, code: 'book-waiting' });
      expect(decision.allow ? '' : decision.reason).toContain('LIB-7 is an open epic');
      expect(readMerge).not.toHaveBeenCalled();
    } finally {
      rmSync(world.projectPath.value, { recursive: true, force: true });
    }
  });
});

describe('spawn admission (spawnRun)', () => {
  it('refuses a plan and a work agent on a book wait, but a task-level wait still permits planning', async () => {
    await expect(assertSpawnAdmitted('SVC-42', 'plan')).rejects.toBeInstanceOf(BookStartRefusedError);
    await expect(assertSpawnAdmitted('SVC-42', 'work')).rejects.toThrow(WAITING);
    // A release wait declared only on an xBRIEF task leaves the issue outside every book.
    useWorld(indexOf([]));
    await expect(assertSpawnAdmitted('SVC-42', 'plan')).resolves.toBeUndefined();
  });

  it('never reads the book for other roles', async () => {
    await expect(assertSpawnAdmitted('SVC-42', 'review')).resolves.toBeUndefined();
    expect(readEvidence).not.toHaveBeenCalled();
  });
});

type RouteResponse = { status: number; body?: unknown };

function routeStart(body: Record<string, unknown>): Promise<RouteResponse> {
  return Effect.runPromise(spawnIssueAgentForRoute({ body: { issueId: 'SVC-42', role: 'work', ...body }, internalRequest: false }).pipe(
    Effect.provideService(EventStoreService, { append: () => Effect.succeed(1), appendAsync: () => Effect.succeed(1) } as never),
    Effect.provideService(IssueLifecycle, { transitionTo: () => Effect.void } as never),
    Effect.provideService(ReadModelService, {} as never),
  ) as Effect.Effect<RouteResponse>);
}

function routeJson(response: RouteResponse): Record<string, unknown> {
  const payload = response.body as { body?: Uint8Array } | null;
  return JSON.parse(payload?.body ? new TextDecoder().decode(payload.body) : '{}') as Record<string, unknown>;
}

async function cliStart(options: Record<string, unknown>): Promise<string> {
  const written: string[] = [];
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { written.push(String(chunk)); return true; });
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`__exit__:${code}`); }) as never);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await expect(issueCommand('SVC-42', { model: '', ...options } as never)).rejects.toThrow('__exit__:1');
  } finally {
    stderr.mockRestore();
    exit.mockRestore();
    log.mockRestore();
  }
  return written.join('');
}

async function reactiveWorkDecision() {
  return decideAutonomousWorkDispatch(await gatherAutonomousWorkDispatchInput('SVC-42', {
    getIssues: () => [{ identifier: 'SVC-42', labels: ['ready', 'released'] }],
    knownPlanned: true,
    pinnedHome: () => ({ home: null }),
    resolveProject: () => ({ projectKey: 'service', projectName: 'service', projectPath: world.projectPath.value }),
    inFlightIssues: () => new Set(),
    activeBookIndex: (world.deps as BookStartDeps).index!,
  }));
}

describe('every start door', () => {
  beforeEach(() => {
    resetAgentStartsInFlight();
    world.projectPath.value = mkdtempSync(join(tmpdir(), 'pan-6944-door-'));
    world.spawnPanCommandDetached.mockReset().mockResolvedValue('activity-1');
    world.spawnAgent.mockReset();
  });

  afterEach(() => {
    resetAgentStartsInFlight();
    rmSync(world.projectPath.value, { recursive: true, force: true });
  });

  it('CLI, HTTP and reactive starts enforce the same wait', async () => {
    // CLI: pan start exits 1 with the reason, before any setup, even with --off-book and --force.
    const cli = await cliStart({ offBook: true, force: true });
    expect(cli).toContain(WAITING);
    expect(world.spawnAgent).not.toHaveBeenCalled();

    // HTTP: POST /api/agents answers 409 with the reason, even with offBook.
    const http = await routeStart({ offBook: true });
    expect(http.status).toBe(409);
    expect(routeJson(http)).toMatchObject({ issueId: 'SVC-42' });
    expect(String(routeJson(http).error)).toContain(WAITING);
    expect(world.spawnPanCommandDetached).not.toHaveBeenCalled();

    // Reactive: the work decision refuses before the released label could pass it, and spawnRun's
    // admission refuses the reactive plan spawn.
    const decision = await reactiveWorkDecision();
    expect(decision).toMatchObject({ allow: false, code: 'book-waiting' });
    expect(decision.allow ? '' : decision.reason).toContain(WAITING);
    await expect(assertSpawnAdmitted('SVC-42', 'plan')).rejects.toThrow(WAITING);

    // Once the tag holds the merged change, the same doors pass.
    readEvidence.mockResolvedValue(SATISFIED);
    // The route passes the book door and stops at the next gate: this harness has no xBRIEF.
    const passed = await routeStart({});
    expect(passed.status).toBe(422);
    expect(String(routeJson(passed).error)).toContain('No workspace xBRIEF found');
    expect(await reactiveWorkDecision()).toMatchObject({ allow: true, releaseSource: 'released-label' });
  });

  it('paused book stays paused', async () => {
    readEvidence.mockResolvedValue(SATISFIED);
    useWorld(indexOf(held(libraryBook({ posture: 'drain' }))));

    expect(await bookStartRefusal('SVC-42')).toContain('is in DRAIN posture');
    expect(await cliStart({ force: true })).toContain('is in DRAIN posture');
    const http = await routeStart({ offBook: true });
    expect(http.status).toBe(409);
    expect(String(routeJson(http).error)).toContain('is in DRAIN posture');
    expect(await reactiveWorkDecision()).toMatchObject({ allow: false, code: 'book-waiting' });
    await expect(assertSpawnAdmitted('SVC-42', 'work')).rejects.toThrow('is in DRAIN posture');
  });
});
