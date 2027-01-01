import { mkdtempSync, writeFileSync, mkdirSync, utimesSync, appendFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Effect } from 'effect';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the conversations-db module
const mockListConversations = vi.fn();
const mockMarkConversationEnded = vi.fn();
const mockMarkConversationRunning = vi.fn();
const mockCleanupUnreferencedConversationAttachments = vi.fn();
const mockListSessionNames = vi.fn();
const mockIsHarnessProcessAlive = vi.fn();
const mockListPaneValues = vi.fn();
const mockGetRuntimeCensus = vi.fn();
const mockRefreshRuntimeCensus = vi.fn();
const mockCreateConversation = vi.fn();
const mockGetConversationByName = vi.fn();
const mockSetClearedToConvId = vi.fn();
const mockListConversationLocators = vi.fn(() => new Set<string>());
const mockIsConversationLocatorOwned = vi.fn(() => false);
// PAN-4739: the sessions the latest census mock returned, so the
// conversation-liveness door can agree with the census by default.
let lastCensusSessions = new Set<string>();

async function buildRuntimeCensusMock() {
  const sessions = await Effect.runPromise(mockListSessionNames());
  lastCensusSessions = new Set(sessions);
  const panesBySession = new Map<string, Array<{ paneDeadStatus: number | null }>>();
  for (const session of sessions) {
    const values = await mockListPaneValues(session);
    panesBySession.set(session, values.map((value: string) => ({
      paneDeadStatus: Number.isFinite(Number(value)) ? Number(value) : null,
    })));
  }
  return {
    sampledAt: Date.now(),
    available: true,
    stale: false,
    error: null,
    panes: [],
    sessionNames: new Set(sessions),
    panesBySession,
  };
}

/** The conversation-liveness door agreeing with the census (PAN-4739). */
async function doorAgreesWithCensus(name: string): Promise<boolean> {
  return lastCensusSessions.has(name) && (await mockIsHarnessProcessAlive(name));
}

vi.mock('../../../../lib/overdeck/conversations.js', () => ({
  listConversations: mockListConversations,
  markConversationEnded: mockMarkConversationEnded,
  markConversationRunning: mockMarkConversationRunning,
  createConversation: mockCreateConversation,
  getConversationByName: mockGetConversationByName,
  setClearedToConvId: mockSetClearedToConvId,
}));

const mockInheritSimpleViewMark = vi.fn();
vi.mock('../../../../lib/overdeck/home-view.js', () => ({ inheritSimpleViewMark: mockInheritSimpleViewMark }));
vi.mock('../../../../lib/overdeck/conversation-batch-lookup.js', () => ({
  listConversationLocators: mockListConversationLocators,
  isConversationLocatorOwned: mockIsConversationLocatorOwned,
}));

// PAN-2652: fork adoption has its own suite; keep the real /clear sentinel reader,
// wrapped in a counting mock so the PAN-2215 seen-cache test can assert it is
// not re-read for a transcript already proven not to be a /clear orphan.
vi.mock('../../../../lib/overdeck/conversation-fork-adoption.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/overdeck/conversation-fork-adoption.js')>();
  return {
    ...original,
    adoptForkedClaudeSessions: vi.fn(async () => undefined),
    readFirstClearTimestamp: vi.fn((path: string) => original.readFirstClearTimestamp(path)),
  };
});

vi.mock('../conversation-attachments.js', () => ({
  cleanupUnreferencedConversationAttachments: mockCleanupUnreferencedConversationAttachments,
  runInBatches: async (
    items: unknown[],
    _batchSize: number,
    fn: (item: unknown) => Promise<unknown>,
  ) => {
    for (const item of items) {
      await fn(item);
    }
  },
}));

vi.mock('../../../../lib/tmux.js', () => ({
  // PAN-3917 (W6): the backend inventory's tmux fallback reads the pane list
  // synchronously; these tests have no tmux server, so it reads as empty.
  listSessionsSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValuesSync: () => [],
  listSessionNames: mockListSessionNames,
  isHarnessProcessAlive: mockIsHarnessProcessAlive,
  listPaneValues: mockListPaneValues,
}));

const mockGetRuntimeCensusSnapshot = vi.fn((): { error: string | null } | null => null);
vi.mock('../../../../lib/runtime-census.js', () => ({
  getRuntimeCensus: mockGetRuntimeCensus,
  refreshRuntimeCensus: mockRefreshRuntimeCensus,
  getRuntimeCensusSnapshot: mockGetRuntimeCensusSnapshot,
  runtimeCensusHasHarnessProcess: (_census: unknown, sessionName: string) =>
    mockIsHarnessProcessAlive(sessionName),
}));

// PAN-3921: the poller reads Herdr's inventory on a Herdr host. Every other
// case runs as a tmux host.
const mockHostBackend = vi.fn(async (): Promise<'herdr' | 'tmux'> => 'tmux');
const mockListHerdrAgents = vi.fn();
const mockConversationHarnessAlive = vi.fn(async (_name: string) => true);
vi.mock('../../../../lib/terminal-backends/select.js', () => ({
  hostTerminalBackendName: mockHostBackend,
}));
vi.mock('../../../../lib/terminal-backends/herdr.js', () => ({
  listHerdrAgents: mockListHerdrAgents,
}));
vi.mock('../../../../lib/overdeck/conversation-liveness.js', () => ({
  conversationHarnessAlive: mockConversationHarnessAlive,
}));

const mockIsRespawnPending = vi.fn();
vi.mock('../pending-respawn.js', () => ({
  isRespawnPending: mockIsRespawnPending,
}));

const mockCloseCompanionTerminalForOwner = vi.fn(async (_ownerSession: string) => undefined);
vi.mock('../../../../lib/overdeck/companion-terminal/index.js', () => ({
  closeCompanionTerminalForOwner: mockCloseCompanionTerminalForOwner,
}));

// PAN-5804: the boot repair and the agent pass have their own suites; here the
// repair has already run unless a case says otherwise.
const mockRepairStaleConversationRows = vi.fn(async () => ({ ran: true, ended: 0 } as {
  ran: boolean; ended: number; skipped?: 'backend-unanswered' | 'census-unknown';
}));
vi.mock('../conversation-row-repair.js', () => ({
  repairStaleConversationRows: mockRepairStaleConversationRows,
}));
const mockPollAgentConversationRows = vi.fn(async (_view: unknown) => ({ ended: 0, revived: 0 }));
vi.mock('../agent-row-lifecycle.js', () => ({
  pollAgentConversationRows: mockPollAgentConversationRows,
}));

// Mock node:child_process so no real tmux processes are spawned
vi.mock('node:child_process', () => ({ exec: vi.fn(), execFile: vi.fn() }));
vi.mock('node:util', () => ({ promisify: vi.fn((fn: unknown) => fn) }));

describe('ConversationLifecycleService — pollConversations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Row re-reads return nothing unless a case stubs them (no leak between cases).
    mockGetConversationByName.mockReset();
    // Default: harness alive in sessions that exist (corpse cases set false explicitly).
    mockIsHarnessProcessAlive.mockResolvedValue(true);
    mockIsRespawnPending.mockReturnValue(false);
    // Default: no dead-pane status available (corpse-diagnostics cases set it).
    mockListPaneValues.mockResolvedValue([]);
    mockGetRuntimeCensus.mockImplementation(buildRuntimeCensusMock);
    mockRefreshRuntimeCensus.mockImplementation(buildRuntimeCensusMock);
    mockHostBackend.mockResolvedValue('tmux');
    // A tmux host normally has no Herdr to ask.
    mockListHerdrAgents.mockRejectedValue(new Error('no herdr socket'));
    // PAN-4739: the door agrees with the census unless a case says otherwise.
    mockConversationHarnessAlive.mockImplementation(doorAgreesWithCensus);
  });

  it('marks active conversations as ended when session is not in tmux list', async () => {
    // No claudeSessionId on the conversation → sessionFile should resolve to null
    // (production computes sessionFile via sessionFilePath(cwd, claudeSessionId)
    // and falls back to null when claudeSessionId is missing).
    mockListConversations.mockReturnValue([
      { name: 'gone-session', tmuxSession: 'conv-gone-session', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed([])); // no sessions alive

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockListSessionNames).toHaveBeenCalledTimes(2);
    expect(mockMarkConversationEnded).toHaveBeenCalledWith('gone-session');
    expect(mockCleanupUnreferencedConversationAttachments).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'gone-session', sessionFile: null }),
    );
    // PAN-3974: an owner that exited on its own takes its companion terminal with it.
    expect(mockCloseCompanionTerminalForOwner).toHaveBeenCalledWith('conv-gone-session');
  });

  it('rechecks the bulk census before ending a session that resumed during the poll', async () => {
    mockListConversations.mockReturnValue([
      { name: 'raced', tmuxSession: 'conv-raced', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    mockListSessionNames
      .mockReturnValueOnce(Effect.succeed([]))
      .mockReturnValueOnce(Effect.succeed(['conv-raced']));

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockListSessionNames).toHaveBeenCalledTimes(2);
    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });

  it('does NOT mark conversations as ended when session is in tmux list', async () => {
    mockListConversations.mockReturnValue([
      { name: 'alive-session', tmuxSession: 'conv-alive-session', status: 'active' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-alive-session']));

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    expect(mockCleanupUnreferencedConversationAttachments).not.toHaveBeenCalled();
  });

  it('fetches the list exactly once per poll', async () => {
    mockListConversations.mockReturnValue([
      { name: 'active-session', tmuxSession: 'conv-active-session', status: 'active' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-active-session']));

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockListConversations).toHaveBeenCalledTimes(1);
    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });

  it('skips already-ended conversations whose session is gone — no re-mark, no re-cleanup (PAN-2215)', async () => {
    mockListConversations.mockReturnValue([
      {
        name: 'dead-long-ago',
        tmuxSession: 'conv-dead-long-ago',
        status: 'ended',
        cwd: '/tmp/work',
        claudeSessionId: null,
        createdAt: '2026-05-24T19:00:00.000Z',
      },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed([])); // no sessions alive

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    expect(mockMarkConversationRunning).not.toHaveBeenCalled();
    expect(mockCleanupUnreferencedConversationAttachments).not.toHaveBeenCalled();
    // The skip is O(1) — no per-row re-read either.
    expect(mockGetConversationByName).not.toHaveBeenCalled();
  });

  it('resurrects an ended conversation whose session and harness are alive (PAN-1972)', async () => {
    mockListConversations.mockReturnValue([
      {
        name: 'latched-ended',
        tmuxSession: 'conv-latched-ended',
        status: 'ended',
        cwd: '/tmp/work',
        claudeSessionId: null,
        createdAt: '2026-05-24T19:00:00.000Z',
      },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-latched-ended']));
    mockIsHarnessProcessAlive.mockResolvedValue(true);

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockMarkConversationRunning).toHaveBeenCalledWith('latched-ended');
    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });

  describe('resurrect vs a just-recorded exit (review of #3988, F3)', () => {
    const ended = (overrides: Record<string, unknown> = {}) => ({
      name: 'just-exited',
      tmuxSession: 'conv-just-exited',
      status: 'ended',
      endedAt: null,
      clearedToConvId: null,
      cwd: '/tmp/work',
      claudeSessionId: null,
      createdAt: '2026-05-24T19:00:00.000Z',
      ...overrides,
    });

    it('does not resurrect a row whose exit was recorded after the census snapshot', async () => {
      const snapshotAt = Date.parse('2026-09-22T10:00:00.000Z');
      mockGetRuntimeCensus.mockImplementation(async () => ({ ...(await buildRuntimeCensusMock()), sampledAt: snapshotAt }));
      const row = ended({ endedAt: '2026-09-22T10:00:01.000Z' });
      mockListConversations.mockReturnValue([row]);
      mockGetConversationByName.mockReturnValue(row);
      mockListSessionNames.mockReturnValue(Effect.succeed(['conv-just-exited']));

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationRunning).not.toHaveBeenCalled();
    });

    it('does not resurrect when a fresh probe finds the harness gone (stale snapshot)', async () => {
      const row = ended({ endedAt: '2020-01-01T00:00:00.000Z' });
      mockListConversations.mockReturnValue([row]);
      mockGetConversationByName.mockReturnValue(row);
      mockListSessionNames.mockReturnValue(Effect.succeed(['conv-just-exited']));
      // The cached census still shows the harness (the gone check, then PAN-5804's
      // listedAlive); the fresh probe does not.
      mockIsHarnessProcessAlive.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationRunning).not.toHaveBeenCalled();
      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
      expect(mockCleanupUnreferencedConversationAttachments).not.toHaveBeenCalled();
    });

    it('does not resurrect when the row changed while the probe ran', async () => {
      const row = ended({ endedAt: '2020-01-01T00:00:00.000Z' });
      mockListConversations.mockReturnValue([row]);
      mockGetConversationByName
        .mockReturnValueOnce(row)
        .mockReturnValueOnce({ ...row, endedAt: '2020-01-01T00:00:09.000Z' });
      mockListSessionNames.mockReturnValue(Effect.succeed(['conv-just-exited']));

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationRunning).not.toHaveBeenCalled();
    });

    it('never resurrects a /clear-ended parent whose session the sibling now runs', async () => {
      mockListConversations.mockReturnValue([ended({ clearedToConvId: 7 })]);
      mockListSessionNames.mockReturnValue(Effect.succeed(['conv-just-exited']));

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationRunning).not.toHaveBeenCalled();
    });

    it('does not end or clean up a row the supervisor exit ended during the census await', async () => {
      const active = { ...ended(), status: 'active' };
      mockListConversations.mockReturnValue([active]);
      mockGetConversationByName
        .mockReturnValueOnce(active) // grace/fork re-read
        .mockReturnValueOnce({ ...active, status: 'ended', endedAt: '2026-09-22T10:00:01.000Z' });
      mockListSessionNames.mockReturnValue(Effect.succeed([]));

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
      expect(mockCleanupUnreferencedConversationAttachments).not.toHaveBeenCalled();
    });
  });

  it('handles empty conversation list without errors', async () => {
    mockListConversations.mockReturnValue([]);

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await expect(pollConversations()).resolves.toBeUndefined();
    // PAN-5804: the tick still reads the view for the agent pass, but touches no conversation row.
    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    expect(mockMarkConversationRunning).not.toHaveBeenCalled();
    expect(mockPollAgentConversationRows).toHaveBeenCalledTimes(1);
  });

  it('marks only gone sessions when multiple active conversations', async () => {
    mockListConversations.mockReturnValue([
      { name: 'alive', tmuxSession: 'conv-alive', status: 'active', sessionFile: '/tmp/alive.jsonl' },
      { name: 'gone', tmuxSession: 'conv-gone', status: 'active', sessionFile: '/tmp/gone.jsonl' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-alive']));

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockListSessionNames).toHaveBeenCalledTimes(2);
    expect(mockMarkConversationEnded).toHaveBeenCalledTimes(1);
    expect(mockMarkConversationEnded).toHaveBeenCalledWith('gone');
    expect(mockCleanupUnreferencedConversationAttachments).toHaveBeenCalledTimes(1);
    expect(mockCleanupUnreferencedConversationAttachments).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'gone' }),
    );
  });

  it('closes each ended row\'s companion before marking it, so a later throw cannot leak it (PAN-3974)', async () => {
    const order: string[] = [];
    mockCloseCompanionTerminalForOwner.mockImplementation(async (ownerSession: string) => {
      order.push(`companion:${ownerSession}`);
    });
    mockMarkConversationEnded.mockImplementation((name: string) => {
      order.push(`ended:${name}`);
    });
    mockListConversations.mockReturnValue([
      { name: 'first', tmuxSession: 'conv-first', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
      { name: 'second', tmuxSession: 'conv-second', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed([]));
    // The loop throws on the second row, after the first was already marked.
    mockGetConversationByName.mockImplementation((name: string) => {
      if (name === 'second') throw new Error('row read failed');
      return undefined;
    });

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(order).toEqual(['companion:conv-first', 'ended:first']);
    expect(mockCloseCompanionTerminalForOwner).not.toHaveBeenCalledWith('conv-second');
    mockCloseCompanionTerminalForOwner.mockReset();
    mockCloseCompanionTerminalForOwner.mockImplementation(async () => undefined);
    mockMarkConversationEnded.mockReset();
  });

  it('a failed companion close never blocks marking the row ended (PAN-3974)', async () => {
    mockCloseCompanionTerminalForOwner.mockRejectedValueOnce(new Error('tmux down'));
    mockListConversations.mockReturnValue([
      { name: 'gone', tmuxSession: 'conv-gone', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed([]));

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockMarkConversationEnded).toHaveBeenCalledWith('gone');
  });

  it('marks a session that is alive but whose harness process has exited (keep-alive corpse)', async () => {
    mockListConversations.mockReturnValue([
      { name: 'corpse', tmuxSession: 'conv-corpse', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    // tmux session IS in the alive list, but the harness process is dead — only
    // the launcher keep-alive `sleep` loop remains. PAN-1638.
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-corpse']));
    mockIsHarnessProcessAlive.mockResolvedValue(false);

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockMarkConversationEnded).toHaveBeenCalledTimes(1);
    expect(mockMarkConversationEnded).toHaveBeenCalledWith('corpse');
  });

  it('logs one summary line per poll tick with sub-counts for sessions gone and keep-alive corpses', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockListConversations.mockReturnValue([
      { name: 'gone-1', tmuxSession: 'conv-gone-1', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
      { name: 'gone-2', tmuxSession: 'conv-gone-2', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
      { name: 'corpse', tmuxSession: 'conv-corpse', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
      { name: 'alive', tmuxSession: 'conv-alive', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-corpse', 'conv-alive']));
    mockIsHarnessProcessAlive.mockImplementation(async (session: string) => session === 'conv-alive');

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockMarkConversationEnded).toHaveBeenCalledTimes(3);
    expect(mockMarkConversationEnded).toHaveBeenCalledWith('gone-1');
    expect(mockMarkConversationEnded).toHaveBeenCalledWith('gone-2');
    expect(mockMarkConversationEnded).toHaveBeenCalledWith('corpse');

    const summaryCalls = consoleSpy.mock.calls.filter(
      ([msg]) => typeof msg === 'string' && msg.startsWith('[conversation-lifecycle] marked'),
    );
    expect(summaryCalls).toHaveLength(1);
    expect(summaryCalls[0][0]).toMatch(/marked 3 conversation\(s\) ended \(2 session\(s\) gone, 1 keep-alive corpses\)/);

    consoleSpy.mockRestore();
  });

  it('captures pane exit status + output.log tail when marking a keep-alive corpse (PAN-2099)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'odh-'));
    const prevHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = home;
    const agentDir = join(home, 'agents', 'conv-diag');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, 'output.log'),
      'earlier noise line\n[Uncaught Exception] Error: ENOSPC: no space left on device, write\nPane is dead (status 1)\n',
    );

    mockListConversations.mockReturnValue([
      { name: 'diag', tmuxSession: 'conv-diag', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-diag']));
    mockIsHarnessProcessAlive.mockResolvedValue(false);
    mockListPaneValues.mockResolvedValue(['1']);
    mockCleanupUnreferencedConversationAttachments.mockResolvedValue(undefined);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let loggedLines: string[] = [];
    try {
      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();
      loggedLines = logSpy.mock.calls.map((c) => String(c[0]));
    } finally {
      logSpy.mockRestore();
      if (prevHome === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = prevHome;
    }

    expect(mockMarkConversationEnded).toHaveBeenCalledWith('diag');
    const corpseLine = loggedLines.find((l) => l.includes('keep-alive corpse'));
    expect(corpseLine).toBeDefined();
    expect(corpseLine).toContain('exitStatus=1');
    expect(corpseLine).toContain('ENOSPC');
  });

  it('does NOT mark a corpse ended while a respawn is in flight for its session', async () => {
    mockListConversations.mockReturnValue([
      { name: 'reviving', tmuxSession: 'conv-reviving', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-reviving']));
    mockIsHarnessProcessAlive.mockResolvedValue(false);
    // Resume endpoint is mid kill→spawn→ready for this session.
    mockIsRespawnPending.mockReturnValue(true);

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });

  describe('does NOT mark ended while a fork/handoff pipeline is in flight (PAN-3860)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('skips a handoff whose external authoring is still running past the spawn grace period (session not yet spawned)', async () => {
      const createdAt = new Date().toISOString();
      const row = {
        name: 'handoff-authoring', tmuxSession: 'conv-handoff-authoring', status: 'active',
        cwd: '/tmp/work', claudeSessionId: null, createdAt, forkStatus: 'handoff',
      };
      mockListConversations.mockReturnValue([row]);
      mockGetConversationByName.mockReturnValue(row);
      // The tmux session doesn't exist yet — the handoff author hasn't finished,
      // so runForkPipeline hasn't reached the spawn step.
      mockListSessionNames.mockReturnValue(Effect.succeed([]));

      // Advance well past SPAWN_GRACE_PERIOD_MS: a >1M-char transcript's
      // pre-compaction + authoring routinely takes minutes (PAN-3860 incident).
      await vi.advanceTimersByTimeAsync(31_000);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    });

    it('keeps a conversation that waits an hour for its first start (PAN-8169)', async () => {
      const row = {
        name: 'waiting', tmuxSession: 'conv-waiting', status: 'active',
        cwd: '/tmp/work', claudeSessionId: null, createdAt: new Date().toISOString(), forkStatus: null, awaitingStart: 'waiting',
      };
      mockListConversations.mockReturnValue([row]);
      mockGetConversationByName.mockReturnValue(row);
      mockListSessionNames.mockReturnValue(Effect.succeed([]));

      await vi.advanceTimersByTimeAsync(60 * 60_000);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    });

    it('skips a fork pipeline whose spawn step has started but the harness has not taken the foreground yet', async () => {
      const createdAt = new Date().toISOString();
      const row = {
        name: 'handoff-spawning', tmuxSession: 'conv-handoff-spawning', status: 'active',
        cwd: '/tmp/work', claudeSessionId: null, createdAt, forkStatus: 'spawning',
      };
      mockListConversations.mockReturnValue([row]);
      mockGetConversationByName.mockReturnValue(row);
      // tmux session exists (spawnConversationSession ran) but the harness
      // process hasn't taken the foreground yet — looks like a keep-alive corpse.
      mockListSessionNames.mockReturnValue(Effect.succeed(['conv-handoff-spawning']));
      mockIsHarnessProcessAlive.mockResolvedValue(false);

      await vi.advanceTimersByTimeAsync(31_000);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    });

    it('still marks ended on the same age/session shape once forkStatus has cleared (control: proves the skip is gated on forkStatus, not age)', async () => {
      const createdAt = new Date().toISOString();
      const row = {
        name: 'handoff-done', tmuxSession: 'conv-handoff-done', status: 'active',
        cwd: '/tmp/work', claudeSessionId: null, createdAt, forkStatus: null,
      };
      mockListConversations.mockReturnValue([row]);
      mockGetConversationByName.mockReturnValue(row);
      mockListSessionNames.mockReturnValue(Effect.succeed([]));

      await vi.advanceTimersByTimeAsync(31_000);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).toHaveBeenCalledWith('handoff-done');
    });
  });

  it('does NOT mark ended when a re-read shows a fresh spawn/attach signal (resume raced the poll)', async () => {
    // Poll-start snapshot: old conversation, harness looks dead (launcher shell
    // still foreground mid-respawn). By mark time, the resume has bumped
    // last_attached_at — the conversation was just revived.
    mockListConversations.mockReturnValue([
      {
        name: 'resumed', tmuxSession: 'conv-resumed', status: 'active', cwd: '/tmp/work',
        claudeSessionId: null, createdAt: '2026-06-09T04:04:38.330Z', lastAttachedAt: null,
      },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-resumed']));
    mockIsHarnessProcessAlive.mockResolvedValue(false);
    mockGetConversationByName.mockReturnValue({
      name: 'resumed', tmuxSession: 'conv-resumed', status: 'active', cwd: '/tmp/work',
      claudeSessionId: null, createdAt: '2026-06-09T04:04:38.330Z',
      lastAttachedAt: new Date().toISOString(),
    });

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });

  it('still marks a corpse ended when the re-read shows no recent spawn/attach signal', async () => {
    const stale = '2026-06-09T04:04:38.330Z';
    mockListConversations.mockReturnValue([
      {
        name: 'true-corpse', tmuxSession: 'conv-true-corpse', status: 'active', cwd: '/tmp/work',
        claudeSessionId: null, createdAt: stale, lastAttachedAt: stale,
      },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-true-corpse']));
    mockIsHarnessProcessAlive.mockResolvedValue(false);
    mockGetConversationByName.mockReturnValue({
      name: 'true-corpse', tmuxSession: 'conv-true-corpse', status: 'active', cwd: '/tmp/work',
      claudeSessionId: null, createdAt: stale, lastAttachedAt: stale,
    });

    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockMarkConversationEnded).toHaveBeenCalledWith('true-corpse');
  });

  describe('mark-time confirmation through conversation-liveness (PAN-4739)', () => {
    const pan4739Warnings = (warn: { mock: { calls: unknown[][] } }) =>
      warn.mock.calls.filter(([message]) => String(message).includes('WARNING (PAN-4739)'));

    it('keeps a conversation active when the census omits its session but conversation-liveness reports the harness alive (PAN-4739)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockListConversations.mockReturnValue([
        { name: 'flap-a', tmuxSession: 'conv-flap-a', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
      ]);
      mockListSessionNames.mockReturnValue(Effect.succeed([]));
      mockConversationHarnessAlive.mockResolvedValue(true);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
      expect(mockCloseCompanionTerminalForOwner).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/WARNING \(PAN-4739\).*conv-flap-a.*gone.*harness alive/);
      warn.mockRestore();
    });

    it('warns once per disagreement episode across ticks (PAN-4739)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockListConversations.mockReturnValue([
        { name: 'flap-b', tmuxSession: 'conv-flap-b', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
      ]);
      mockListSessionNames.mockReturnValue(Effect.succeed([]));
      mockConversationHarnessAlive.mockResolvedValue(true);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();
      await pollConversations();

      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
      expect(pan4739Warnings(warn)).toHaveLength(1);
      warn.mockRestore();
    });

    it('keeps a keep-alive corpse verdict active when the door reports the harness alive (PAN-4739)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockListConversations.mockReturnValue([
        { name: 'flap-c', tmuxSession: 'conv-flap-c', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
      ]);
      mockListSessionNames.mockReturnValue(Effect.succeed(['conv-flap-c']));
      mockIsHarnessProcessAlive.mockResolvedValue(false);
      mockConversationHarnessAlive.mockResolvedValue(true);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
      const warnings = pan4739Warnings(warn);
      expect(warnings).toHaveLength(1);
      expect(String(warnings[0]?.[0])).toContain('conv-flap-c without a harness process');
      warn.mockRestore();
    });

    it('still ends the row when the census and conversation-liveness agree the harness is dead (PAN-4739)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockListConversations.mockReturnValue([
        { name: 'flap-d', tmuxSession: 'conv-flap-d', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
      ]);
      mockListSessionNames.mockReturnValue(Effect.succeed([]));
      mockConversationHarnessAlive.mockResolvedValue(false);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).toHaveBeenCalledWith('flap-d');
      expect(pan4739Warnings(warn)).toHaveLength(0);
      warn.mockRestore();
    });

    it('does not ask conversation-liveness on a tick with nothing to end (PAN-4739, NFR-1)', async () => {
      mockListConversations.mockReturnValue([
        { name: 'flap-e', tmuxSession: 'conv-flap-e', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
      ]);
      mockListSessionNames.mockReturnValue(Effect.succeed(['conv-flap-e']));
      mockIsHarnessProcessAlive.mockResolvedValue(true);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
      expect(mockConversationHarnessAlive).not.toHaveBeenCalled();
    });
  });

  it('does not throw when listConversations errors', async () => {
    mockListConversations.mockImplementation(() => { throw new Error('DB error'); });

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await expect(pollConversations()).resolves.toBeUndefined();
  });
});

describe('ConversationLifecycleService — detectOrphanedClaudeCodeSessions (PAN-1458)', () => {
  // Each test uses a fresh tmp $HOME so the encoded ~/.claude/projects/<cwd> path is isolated.
  let fakeHome: string;
  let projectDir: string;
  let cwd: string;

  beforeEach(() => {
    vi.clearAllMocks();
    // Default: harness alive in sessions that exist (corpse cases set false explicitly).
    mockIsHarnessProcessAlive.mockResolvedValue(true);
    // Default: nothing owned, so tests opt in to the locators they need.
    mockListConversationLocators.mockReturnValue(new Set<string>());
    mockIsConversationLocatorOwned.mockReturnValue(false);
    fakeHome = mkdtempSync(join(tmpdir(), 'pan-clear-orphan-'));
    cwd = '/work/myproj';
    // encodeClaudeProjectDir(/work/myproj) → -work-myproj (slashes/dots collapse to dashes)
    projectDir = join(fakeHome, '.claude', 'projects', '-work-myproj');
    mkdirSync(projectDir, { recursive: true });
    vi.stubEnv('HOME', fakeHome);
  });

  function writeJsonl(filename: string, lines: object[], mtimeMs: number): string {
    const filepath = join(projectDir, filename);
    writeFileSync(filepath, lines.map((l) => JSON.stringify(l)).join('\n'), 'utf-8');
    const mtimeSec = mtimeMs / 1000;
    utimesSync(filepath, mtimeSec, mtimeSec);
    return filepath;
  }

  it('adopts a post-/clear orphan and links the parent conversation', async () => {
    const parentSessionId = 'aaaaaaaa-1111-1111-1111-aaaaaaaaaaaa';
    const orphanSessionId = 'bbbbbbbb-2222-2222-2222-bbbbbbbbbbbb';

    // Parent's JSONL — older mtime
    writeJsonl(
      `${parentSessionId}.jsonl`,
      [
        { type: 'user', message: { role: 'user', content: 'hello world' }, timestamp: '2026-05-24T19:30:00.000Z' },
      ],
      Date.parse('2026-05-24T19:48:00.000Z'),
    );

    // Orphan's JSONL — /clear sentinel on line 2, mtime AFTER parent
    writeJsonl(
      `${orphanSessionId}.jsonl`,
      [
        { type: 'file-history-snapshot', messageId: 'x', snapshot: {}, isSnapshotUpdate: false },
        {
          type: 'user',
          message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' },
          timestamp: '2026-05-24T19:50:00.000Z',
        },
      ],
      Date.parse('2026-05-24T19:50:30.000Z'),
    );

    const parent = {
      id: 100,
      name: 'parent-conv',
      tmuxSession: 'conv-parent',
      status: 'active',
      cwd,
      issueId: 'PAN-123',
      claudeSessionId: parentSessionId,
      title: 'Original work',
      titleSource: 'ai',
      titleSeed: null,
      totalCost: 0,
      archivedAt: null,
      model: 'claude-opus-4-7',
      effort: null,
      forkStatus: null,
      forkError: null,
      harness: 'claude-code',
      deliveryMethod: null,
      spawnError: null,
      handoffDocPath: null,
      handoffTargetConvId: null,
      forkFallbackReason: null,
      clearedToConvId: null,
      createdAt: '2026-05-24T19:00:00.000Z',
      endedAt: null,
      lastAttachedAt: '2026-05-24T19:48:00.000Z',
      bareContext: true,
      skipClaudeMd: true,
      skillOverrides: { grilling: false },
    };

    mockListConversations.mockReturnValue([parent]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-parent']));
    mockListConversationLocators.mockReturnValue(new Set([parentSessionId]));
    mockCreateConversation.mockReturnValue({ id: 200, name: 'parent-conv-post-clear-bbbbbbbb' });

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockCreateConversation).toHaveBeenCalledTimes(1);
    expect(mockCreateConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'parent-conv-post-clear-bbbbbbbb',
        tmuxSession: 'conv-parent',
        cwd,
        issueId: 'PAN-123',
        claudeSessionId: orphanSessionId,
        title: '[post-/clear] Original work',
        titleSource: 'auto',
        titleSeed: '[post-/clear] Original work',
        model: 'claude-opus-4-7',
        harness: 'claude-code',
        // PAN-4486: the sibling keeps the parent's launch context.
        bareContext: true,
        skipClaudeMd: true,
        skillOverrides: { grilling: false },
      }),
    );
    expect(mockInheritSimpleViewMark).toHaveBeenCalledWith('parent-conv', 'parent-conv-post-clear-bbbbbbbb'); // PAN-8315
    expect(mockSetClearedToConvId).toHaveBeenCalledWith('parent-conv', 200);
    expect(mockMarkConversationEnded).toHaveBeenCalledWith('parent-conv');
  });

  it('skips JSONLs that are already linked to a conversation', async () => {
    const known = 'cccccccc-3333-3333-3333-cccccccccccc';
    writeJsonl(
      `${known}.jsonl`,
      [
        {
          type: 'user',
          message: { role: 'user', content: '<command-name>/clear</command-name>' },
          timestamp: '2026-05-24T19:50:00.000Z',
        },
      ],
      Date.parse('2026-05-24T19:50:30.000Z'),
    );

    mockListConversations.mockReturnValue([
      { id: 1, name: 'p', tmuxSession: 'conv-p', status: 'active', cwd, claudeSessionId: 'parent-uuid', harness: 'claude-code', title: null },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-p']));
    mockListConversationLocators.mockReturnValue(new Set([known])); // every session lookup says "known"

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockCreateConversation).not.toHaveBeenCalled();
    expect(mockSetClearedToConvId).not.toHaveBeenCalled();
  });

  it('skips orphans with no Overdeck parent in the same cwd', async () => {
    const orphan = 'dddddddd-4444-4444-4444-dddddddddddd';
    writeJsonl(
      `${orphan}.jsonl`,
      [
        {
          type: 'user',
          message: { role: 'user', content: '<command-name>/clear</command-name>' },
          timestamp: '2026-05-24T19:50:00.000Z',
        },
      ],
      Date.parse('2026-05-24T19:50:30.000Z'),
    );

    // No active conversation has this cwd
    mockListConversations.mockReturnValue([]);
    mockListSessionNames.mockReturnValue(Effect.succeed([]));

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it('does not adopt JSONLs without the /clear sentinel', async () => {
    const parent = 'eeeeeeee-5555-5555-5555-eeeeeeeeeeee';
    const peer = 'ffffffff-6666-6666-6666-ffffffffffff';

    writeJsonl(
      `${parent}.jsonl`,
      [{ type: 'user', message: { role: 'user', content: 'hi' }, timestamp: '2026-05-24T19:30:00.000Z' }],
      Date.parse('2026-05-24T19:48:00.000Z'),
    );
    // Peer JSONL — no /clear sentinel (e.g., a standalone Claude Code session that started independently)
    writeJsonl(
      `${peer}.jsonl`,
      [{ type: 'user', message: { role: 'user', content: 'hello from another session' }, timestamp: '2026-05-24T19:50:00.000Z' }],
      Date.parse('2026-05-24T19:50:30.000Z'),
    );

    mockListConversations.mockReturnValue([
      { id: 1, name: 'p', tmuxSession: 'conv-p', status: 'active', cwd, claudeSessionId: parent, harness: 'claude-code', title: 'parent' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-p']));
    mockListConversationLocators.mockReturnValue(new Set([parent]));

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it('excludes ended conversations from orphan detection so their cwd is never scanned (PAN-2215)', async () => {
    const orphan = 'abcdabcd-7777-7777-7777-abcdabcdabcd';
    writeJsonl(
      `${orphan}.jsonl`,
      [
        {
          type: 'user',
          message: { role: 'user', content: '<command-name>/clear</command-name>' },
          timestamp: '2026-05-24T19:50:00.000Z',
        },
      ],
      Date.parse('2026-05-24T19:50:30.000Z'),
    );

    // The only conversation rooted at this cwd is ended — its project dir must
    // not be readdir'd or have its transcripts opened.
    mockListConversations.mockReturnValue([
      { id: 1, name: 'was-here', tmuxSession: 'conv-was-here', status: 'ended', cwd, claudeSessionId: 'gone-uuid', harness: 'claude-code', title: null, createdAt: '2026-05-24T19:00:00.000Z' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed([]));

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockListConversationLocators).not.toHaveBeenCalled();
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it('scans a definitively-non-orphan transcript only once per boot (PAN-2215 seen-cache)', async () => {
    const parent = '99999999-8888-8888-8888-999999999999';
    const peer = '12121212-3434-3434-3434-121212121212';

    writeJsonl(
      `${parent}.jsonl`,
      [{ type: 'user', message: { role: 'user', content: 'hi' }, timestamp: '2026-05-24T19:30:00.000Z' }],
      Date.parse('2026-05-24T19:48:00.000Z'),
    );
    // Six full lines with no /clear sentinel → the null verdict is definitive
    // (the 5-line detection window is provably complete), so the second poll
    // must skip this file entirely — no DB lookup, no file open.
    writeJsonl(
      `${peer}.jsonl`,
      Array.from({ length: 6 }, (_, i) => ({
        type: 'user',
        message: { role: 'user', content: `line ${i}` },
        timestamp: '2026-05-24T19:50:00.000Z',
      })),
      Date.parse('2026-05-24T19:50:30.000Z'),
    );

    mockListConversations.mockReturnValue([
      { id: 1, name: 'p', tmuxSession: 'conv-p', status: 'active', cwd, claudeSessionId: parent, harness: 'claude-code', title: 'parent' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-p']));
    mockListConversationLocators.mockReturnValue(new Set([parent]));

    const { readFirstClearTimestamp } = await import('../../../../lib/overdeck/conversation-fork-adoption.js');
    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();
    await pollConversations();

    const peerReads = vi.mocked(readFirstClearTimestamp).mock.calls.filter(([path]) => path.includes(peer));
    expect(peerReads).toHaveLength(1);
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it('skips every owned transcript via the per-tick locator Set, even at scale (4000 transcripts)', async () => {
    const parentSessionId = 'owned-parent-aaaa-aaaa-aaaaaaaaaaaa';
    const owned = new Set<string>([parentSessionId]);
    for (let i = 0; i < 4000; i++) {
      const sessionId = `owned-${String(i).padStart(6, '0')}-0000-0000-0000-000000000000`;
      writeFileSync(
        join(projectDir, `${sessionId}.jsonl`),
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' }, timestamp: '2026-05-24T19:30:00.000Z' }),
        'utf-8',
      );
      owned.add(sessionId);
    }

    mockListConversations.mockReturnValue([
      { id: 1, name: 'p', tmuxSession: 'conv-p', status: 'active', cwd, claudeSessionId: parentSessionId, harness: 'claude-code', title: 'parent' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-p']));
    mockListConversationLocators.mockReturnValue(owned);

    const { readFirstClearTimestamp } = await import('../../../../lib/overdeck/conversation-fork-adoption.js');
    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();
    await pollConversations();

    expect(mockListConversationLocators).toHaveBeenCalledTimes(2);
    expect(mockIsConversationLocatorOwned).not.toHaveBeenCalled();
    expect(vi.mocked(readFirstClearTimestamp)).not.toHaveBeenCalled();
    expect(mockCreateConversation).not.toHaveBeenCalled();
  }, 20_000);

  it('skips a /clear orphan that the mid-tick re-check reports as already owned', async () => {
    const parentSessionId = 'aaaaaaaa-1111-1111-1111-aaaaaaaaaaaa';
    const orphanSessionId = 'bbbbbbbb-2222-2222-2222-bbbbbbbbbbbb';

    writeJsonl(
      `${parentSessionId}.jsonl`,
      [{ type: 'user', message: { role: 'user', content: 'hello world' }, timestamp: '2026-05-24T19:30:00.000Z' }],
      Date.parse('2026-05-24T19:48:00.000Z'),
    );
    writeJsonl(
      `${orphanSessionId}.jsonl`,
      [
        { type: 'file-history-snapshot', messageId: 'x', snapshot: {}, isSnapshotUpdate: false },
        {
          type: 'user',
          message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' },
          timestamp: '2026-05-24T19:50:00.000Z',
        },
      ],
      Date.parse('2026-05-24T19:50:30.000Z'),
    );

    mockListConversations.mockReturnValue([
      { id: 1, name: 'parent-conv', tmuxSession: 'conv-parent', status: 'active', cwd, claudeSessionId: parentSessionId, harness: 'claude-code', title: 'Original work' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-parent']));
    mockListConversationLocators.mockReturnValue(new Set([parentSessionId]));
    mockIsConversationLocatorOwned.mockImplementation((id: string) => id === orphanSessionId);

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it('adopts a shared-project-dir orphan only once per tick when two cwds encode to the same dir', async () => {
    const parentASessionId = 'aaaa1111-0000-0000-0000-000000000001';
    const parentBSessionId = 'bbbb2222-0000-0000-0000-000000000002';
    const orphanSessionId = 'cccc3333-0000-0000-0000-000000000003';

    writeJsonl(
      `${parentASessionId}.jsonl`,
      [{ type: 'user', message: { role: 'user', content: 'hi from A' }, timestamp: '2026-05-24T19:30:00.000Z' }],
      Date.parse('2026-05-24T19:48:00.000Z'),
    );
    writeJsonl(
      `${parentBSessionId}.jsonl`,
      [{ type: 'user', message: { role: 'user', content: 'hi from B' }, timestamp: '2026-05-24T19:30:00.000Z' }],
      Date.parse('2026-05-24T19:47:00.000Z'),
    );
    writeJsonl(
      `${orphanSessionId}.jsonl`,
      [
        { type: 'file-history-snapshot', messageId: 'x', snapshot: {}, isSnapshotUpdate: false },
        {
          type: 'user',
          message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' },
          timestamp: '2026-05-24T19:50:00.000Z',
        },
      ],
      Date.parse('2026-05-24T19:50:30.000Z'),
    );

    mockListConversations.mockReturnValue([
      { id: 1, name: 'parent-a', tmuxSession: 'conv-parent-a', status: 'active', cwd: '/work/myproj', claudeSessionId: parentASessionId, harness: 'claude-code', title: 'A' },
      { id: 2, name: 'parent-b', tmuxSession: 'conv-parent-b', status: 'active', cwd: '/work.myproj', claudeSessionId: parentBSessionId, harness: 'claude-code', title: 'B' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-parent-a', 'conv-parent-b']));
    mockListConversationLocators.mockReturnValue(new Set([parentASessionId, parentBSessionId]));
    mockCreateConversation.mockReturnValue({ id: 999, name: 'sibling' });

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockCreateConversation).toHaveBeenCalledTimes(1);
  });

  it('re-reads an unowned short transcript only when its stat changes (PAN-5369)', async () => {
    const parentSessionId = 'short-parent-aaaa-aaaa-aaaaaaaaaaaa';
    const shortOrphanSessionId = 'short-orphan-bbbb-bbbb-bbbbbbbbbbbb';

    writeJsonl(
      `${parentSessionId}.jsonl`,
      [{ type: 'user', message: { role: 'user', content: 'hi' }, timestamp: '2026-05-24T19:30:00.000Z' }],
      Date.parse('2026-05-24T19:48:00.000Z'),
    );
    const shortPath = writeJsonl(
      `${shortOrphanSessionId}.jsonl`,
      [
        { type: 'user', message: { role: 'user', content: 'line 1' }, timestamp: '2026-05-24T19:50:00.000Z' },
        { type: 'user', message: { role: 'user', content: 'line 2' }, timestamp: '2026-05-24T19:50:05.000Z' },
      ],
      Date.parse('2026-05-24T19:50:30.000Z'),
    );

    mockListConversations.mockReturnValue([
      { id: 1, name: 'p', tmuxSession: 'conv-p', status: 'active', cwd, claudeSessionId: parentSessionId, harness: 'claude-code', title: 'parent' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-p']));
    mockListConversationLocators.mockReturnValue(new Set([parentSessionId]));

    const { readFirstClearTimestamp } = await import('../../../../lib/overdeck/conversation-fork-adoption.js');
    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();
    await pollConversations();

    let reads = vi.mocked(readFirstClearTimestamp).mock.calls.filter(([path]) => path === shortPath);
    expect(reads).toHaveLength(1);

    appendFileSync(
      shortPath,
      '\n' + JSON.stringify({ type: 'user', message: { role: 'user', content: 'line 3' }, timestamp: '2026-05-24T19:50:10.000Z' }),
    );
    const laterMtimeSec = Date.parse('2026-05-24T19:50:40.000Z') / 1000;
    utimesSync(shortPath, laterMtimeSec, laterMtimeSec);

    await pollConversations();

    reads = vi.mocked(readFirstClearTimestamp).mock.calls.filter(([path]) => path === shortPath);
    expect(reads).toHaveLength(2);
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it('adopts a short transcript once it gains the /clear sentinel after a stat change (PAN-5369)', async () => {
    const parentSessionId = 'short-adopt-parent-aaaa-aaaaaaaaaaaa';
    const orphanSessionId = 'short-adopt-orphan-bbbb-bbbbbbbbbbbb';

    writeJsonl(
      `${parentSessionId}.jsonl`,
      [{ type: 'user', message: { role: 'user', content: 'hi' }, timestamp: '2026-05-24T19:30:00.000Z' }],
      Date.parse('2026-05-24T19:48:00.000Z'),
    );
    const orphanPath = writeJsonl(
      `${orphanSessionId}.jsonl`,
      [{ type: 'user', message: { role: 'user', content: 'not yet cleared' }, timestamp: '2026-05-24T19:50:00.000Z' }],
      Date.parse('2026-05-24T19:50:05.000Z'),
    );

    mockListConversations.mockReturnValue([
      { id: 1, name: 'parent-conv', tmuxSession: 'conv-parent', status: 'active', cwd, claudeSessionId: parentSessionId, harness: 'claude-code', title: 'Original work' },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed(['conv-parent']));
    mockListConversationLocators.mockReturnValue(new Set([parentSessionId]));
    mockCreateConversation.mockReturnValue({ id: 321, name: 'parent-conv-post-clear' });

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();
    expect(mockCreateConversation).not.toHaveBeenCalled();

    appendFileSync(
      orphanPath,
      '\n' + JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' },
        timestamp: '2026-05-24T19:50:30.000Z',
      }),
    );
    const clearedMtimeSec = Date.parse('2026-05-24T19:50:45.000Z') / 1000;
    utimesSync(orphanPath, clearedMtimeSec, clearedMtimeSec);

    await pollConversations();

    expect(mockCreateConversation).toHaveBeenCalledTimes(1);
  });
});

describe('ConversationLifecycleService — pollConversations on a Herdr host (PAN-3921)', () => {
  const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
  const noTmuxServer = async () => ({
    sampledAt: Date.now(),
    available: false,
    error: 'Command failed: tmux list-panes -a\nerror connecting to /tmp/tmux-1000/overdeck (No such file or directory)',
    sessionNames: new Set<string>(),
    panesBySession: new Map(),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConversationByName.mockReset();
    mockHostBackend.mockResolvedValue('herdr');
    mockIsRespawnPending.mockReturnValue(false);
    mockIsHarnessProcessAlive.mockResolvedValue(true);
    // On a Herdr host the door answers from Herdr's inventory (PAN-4739: the
    // patrol now asks it before ending a row, so it must not read alive for an
    // agent Herdr no longer holds).
    mockConversationHarnessAlive.mockImplementation(async (name: string) => {
      const agents = await Promise.resolve(mockListHerdrAgents()).catch(() => []);
      return (agents as Array<{ agentId: string; state: string }>)
        .some((agent) => agent.agentId === name && agent.state !== 'exited');
    });
    mockGetRuntimeCensus.mockImplementation(noTmuxServer);
    mockRefreshRuntimeCensus.mockImplementation(noTmuxServer);
  });

  afterEach(() => {
    mockHostBackend.mockResolvedValue('tmux');
  });

  it('ends a conversation Herdr no longer holds once it is past the 90s grace', async () => {
    mockListConversations.mockReturnValue([
      { name: 'gone', tmuxSession: 'conv-gone', status: 'active', cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(120) },
    ]);
    mockListHerdrAgents.mockResolvedValue([]);

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockMarkConversationEnded).toHaveBeenCalledWith('gone');
  });

  it('leaves a conversation absent from Herdr alone inside the 90s grace', async () => {
    mockListConversations.mockReturnValue([
      { name: 'young', tmuxSession: 'conv-young', status: 'active', cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(45) },
    ]);
    mockListHerdrAgents.mockResolvedValue([]);

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });

  it('ends a conversation whose Herdr agent exited', async () => {
    mockListConversations.mockReturnValue([
      { name: 'corpse', tmuxSession: 'conv-corpse', status: 'active', cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(300) },
    ]);
    mockListHerdrAgents.mockResolvedValue([{ agentId: 'conv-corpse', state: 'exited' }]);

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockMarkConversationEnded).toHaveBeenCalledWith('corpse');
  });

  it('keeps an active conversation whose Herdr agent is idle, and resurrects an ended one', async () => {
    // One timestamp for every read of the row: resurrection compares `endedAt` between two reads.
    const endedAt = secondsAgo(200);
    mockListConversations.mockReturnValue([
      { name: 'live', tmuxSession: 'conv-live', status: 'active', cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(300) },
      { name: 'latched', tmuxSession: 'conv-latched', status: 'ended', endedAt, cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(300) },
    ]);
    mockGetConversationByName.mockImplementation((name: string) => (name === 'latched'
      ? { name: 'latched', tmuxSession: 'conv-latched', status: 'ended', endedAt, clearedToConvId: null }
      : undefined));
    mockListHerdrAgents.mockResolvedValue([
      { agentId: 'conv-live', state: 'idle' },
      { agentId: 'conv-latched', state: 'idle' },
    ]);

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    expect(mockMarkConversationRunning).toHaveBeenCalledWith('latched');
    expect(mockMarkConversationRunning).not.toHaveBeenCalledWith('live');
  });

  it('keeps a pre-Herdr conversation whose tmux session is still alive', async () => {
    mockListConversations.mockReturnValue([
      { name: 'legacy', tmuxSession: 'conv-legacy', status: 'active', cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(300) },
    ]);
    mockListHerdrAgents.mockResolvedValue([]);
    const legacyCensus = async () => ({
      sampledAt: Date.now(),
      available: true,
      sessionNames: new Set(['conv-legacy']),
      panesBySession: new Map(),
    });
    mockGetRuntimeCensus.mockImplementation(legacyCensus);
    mockRefreshRuntimeCensus.mockImplementation(legacyCensus);

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });

  it('marks nothing Herdr does not list while the tmux census is failing', async () => {
    mockListConversations.mockReturnValue([
      { name: 'legacy-a', tmuxSession: 'conv-legacy-a', status: 'active', cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(300) },
      { name: 'legacy-b', tmuxSession: 'conv-legacy-b', status: 'active', cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(300) },
    ]);
    mockListHerdrAgents.mockResolvedValue([{ agentId: 'conv-other', state: 'idle' }]);
    const failingCensus = async () => ({
      sampledAt: Date.now(),
      available: false,
      error: 'Command failed: tmux list-panes -a: timed out',
      sessionNames: new Set<string>(),
      panesBySession: new Map(),
    });
    mockGetRuntimeCensus.mockImplementation(failingCensus);
    mockRefreshRuntimeCensus.mockImplementation(failingCensus);

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    expect(mockCloseCompanionTerminalForOwner).not.toHaveBeenCalled();
  });

  describe('resurrection needs positive evidence (PAN-5804)', () => {
    const latched = {
      name: 'latched', tmuxSession: 'conv-latched', status: 'ended', endedAt: secondsAgo(200),
      clearedToConvId: null, cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(300),
    };

    it('does not resurrect an ended row Herdr does not list while the census is unknown', async () => {
      mockListConversations.mockReturnValue([latched]);
      mockGetConversationByName.mockReturnValue(latched);
      mockListHerdrAgents.mockResolvedValue([]);
      // An indeterminate Herdr probe reads alive through the door.
      mockConversationHarnessAlive.mockResolvedValue(true);
      const timedOut = async () => ({
        sampledAt: Date.now(),
        available: false,
        error: 'Command failed: tmux list-panes -a: timed out',
        sessionNames: new Set<string>(),
        panesBySession: new Map(),
      });
      mockGetRuntimeCensus.mockImplementation(timedOut);
      mockRefreshRuntimeCensus.mockImplementation(timedOut);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationRunning).not.toHaveBeenCalled();
    });

    it('still resurrects an ended row Herdr lists alive', async () => {
      mockListConversations.mockReturnValue([latched]);
      mockGetConversationByName.mockReturnValue(latched);
      mockListHerdrAgents.mockResolvedValue([{ agentId: 'conv-latched', state: 'idle' }]);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationRunning).toHaveBeenCalledTimes(1);
      expect(mockMarkConversationRunning).toHaveBeenCalledWith('latched');
    });
  });

  describe('legacy tmux vouching (PAN-5804)', () => {
    const censusFailing = (error: string) => {
      const census = async () => ({
        sampledAt: Date.now(),
        available: false,
        error,
        sessionNames: new Set<string>(),
        panesBySession: new Map(),
      });
      mockGetRuntimeCensus.mockImplementation(census);
      mockRefreshRuntimeCensus.mockImplementation(census);
    };
    const oldRow = () => mockListConversations.mockReturnValue([
      { name: 'gone', tmuxSession: 'conv-gone', status: 'active', cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(300) },
    ]);

    it('a Herdr host with no tmux binary ends a conversation Herdr does not list', async () => {
      oldRow();
      mockListHerdrAgents.mockResolvedValue([]);
      censusFailing('spawn tmux ENOENT (skipped: not on PATH)');

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).toHaveBeenCalledWith('gone');
    });

    it('a Herdr host whose census timed out keeps a conversation Herdr does not list', async () => {
      oldRow();
      mockListHerdrAgents.mockResolvedValue([]);
      censusFailing('Command failed: tmux -L overdeck -u list-panes -a timed out');

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    });

    it('a permission-denied socket error does not vouch for legacy tmux', async () => {
      oldRow();
      mockListHerdrAgents.mockResolvedValue([]);
      censusFailing('Command failed: tmux list-panes -a\nerror connecting to /tmp/tmux-1000/overdeck (Permission denied)');

      const { readConversationLivenessView } = await import('../conversation-liveness-view.js');
      expect((await readConversationLivenessView(false))?.legacyKnown).toBe(false);

      const { pollConversations } = await import('../conversation-lifecycle.js');
      await pollConversations();

      expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    });

    it('a tmux view built from an available census vouches for legacy tmux', async () => {
      mockHostBackend.mockResolvedValue('tmux');
      mockListSessionNames.mockReturnValue(Effect.succeed([]));
      mockGetRuntimeCensus.mockImplementation(buildRuntimeCensusMock);

      const { readConversationLivenessView } = await import('../conversation-liveness-view.js');
      expect((await readConversationLivenessView(false))?.legacyKnown).toBe(true);
    });
  });

  it('marks nothing when Herdr does not answer', async () => {
    mockListConversations.mockReturnValue([
      { name: 'gone', tmuxSession: 'conv-gone', status: 'active', cwd: '/tmp/work', claudeSessionId: null, createdAt: secondsAgo(300) },
    ]);
    mockListHerdrAgents.mockRejectedValue(new Error('socket down'));

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });
});

// PAN-3931: every poll writes the shared conversations table. A peer dashboard
// (OVERDECK_DISABLE_DEACON=1) must start no poller, so it can never mark the
// primary's live conversations ended.
describe('ConversationLifecycleService — peer dashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });
  afterEach(async () => {
    const { stopConversationLifecycleService } = await import('../conversation-lifecycle.js');
    stopConversationLifecycleService();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('starts no poller and ends no conversation in a peer dashboard', async () => {
    vi.stubEnv('OVERDECK_DISABLE_DEACON', '1');
    mockListConversations.mockReturnValue([
      { name: 'primary-live', tmuxSession: 'conv-primary-live', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed([]));

    const { startConversationLifecycleService } = await import('../conversation-lifecycle.js');
    expect(startConversationLifecycleService()).toBe(false);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(mockListConversations).not.toHaveBeenCalled();
    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });

  it('starts the poller in the primary dashboard', async () => {
    vi.stubEnv('OVERDECK_DISABLE_DEACON', '');
    mockListConversations.mockReturnValue([]);
    // PAN-5804: the tick reads the view before the conversation list, so give it a census that answers.
    mockHostBackend.mockResolvedValue('tmux');
    mockListSessionNames.mockReturnValue(Effect.succeed([]));
    mockGetRuntimeCensus.mockImplementation(buildRuntimeCensusMock);

    const { startConversationLifecycleService } = await import('../conversation-lifecycle.js');
    expect(startConversationLifecycleService()).toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockListConversations).toHaveBeenCalled();
  });
});

describe('ConversationLifecycleService — rollback to tmux (PAN-3921)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConversationByName.mockReset();
    mockHostBackend.mockResolvedValue('tmux');
    mockIsRespawnPending.mockReturnValue(false);
    mockIsHarnessProcessAlive.mockResolvedValue(false);
    mockListPaneValues.mockResolvedValue([]);
    mockGetRuntimeCensus.mockImplementation(buildRuntimeCensusMock);
    mockRefreshRuntimeCensus.mockImplementation(buildRuntimeCensusMock);
    mockConversationHarnessAlive.mockImplementation(doorAgreesWithCensus);
  });

  it('keeps a conversation still running in a Herdr pane after the host flips to tmux', async () => {
    mockListConversations.mockReturnValue([
      { name: 'on-herdr', tmuxSession: 'conv-on-herdr', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed([]));
    mockListHerdrAgents.mockResolvedValue([{ agentId: 'conv-on-herdr', state: 'idle' }]);

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });

  it('still ends a conversation that neither tmux nor Herdr holds', async () => {
    mockListConversations.mockReturnValue([
      { name: 'gone', tmuxSession: 'conv-gone', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
    ]);
    mockListSessionNames.mockReturnValue(Effect.succeed([]));
    mockListHerdrAgents.mockResolvedValue([]);

    const { pollConversations } = await import('../conversation-lifecycle.js');
    await pollConversations();

    expect(mockMarkConversationEnded).toHaveBeenCalledWith('gone');
  });
});

describe('ConversationLifecycleService — poll tick order (PAN-5804)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockGetConversationByName.mockReset();
    mockHostBackend.mockResolvedValue('tmux');
    mockIsRespawnPending.mockReturnValue(false);
    mockIsHarnessProcessAlive.mockResolvedValue(true);
    mockListPaneValues.mockResolvedValue([]);
    mockGetRuntimeCensus.mockImplementation(buildRuntimeCensusMock);
    mockRefreshRuntimeCensus.mockImplementation(buildRuntimeCensusMock);
    mockListHerdrAgents.mockRejectedValue(new Error('no herdr socket'));
    mockConversationHarnessAlive.mockImplementation(doorAgreesWithCensus);
    mockListSessionNames.mockReturnValue(Effect.succeed([]));
    mockRepairStaleConversationRows.mockReset().mockResolvedValue({ ran: true, ended: 0 });
    const { resetConversationLifecycleForTests } = await import('../conversation-lifecycle.js');
    resetConversationLifecycleForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const goneRow = () => mockListConversations.mockReturnValue([
    { name: 'gone', tmuxSession: 'conv-gone', status: 'active', cwd: '/tmp/work', claudeSessionId: null },
  ]);

  it('runs the boot repair before the conversation pass on the first tick, and not again after it ran', async () => {
    goneRow();
    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();
    expect(mockRepairStaleConversationRows).toHaveBeenCalledTimes(1);
    expect(mockMarkConversationEnded).toHaveBeenCalledWith('gone');
    expect(mockRepairStaleConversationRows.mock.invocationCallOrder[0])
      .toBeLessThan(mockMarkConversationEnded.mock.invocationCallOrder[0]!);

    await pollConversations();
    expect(mockRepairStaleConversationRows).toHaveBeenCalledTimes(1);
  });

  it('ends and revives nothing while the boot repair reports backend-unanswered, then runs both passes once it succeeds', async () => {
    goneRow();
    mockRepairStaleConversationRows.mockResolvedValueOnce({ ran: false, ended: 0, skipped: 'backend-unanswered' });
    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();
    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
    expect(mockMarkConversationRunning).not.toHaveBeenCalled();
    expect(mockPollAgentConversationRows).not.toHaveBeenCalled();

    await pollConversations();
    expect(mockRepairStaleConversationRows).toHaveBeenCalledTimes(2);
    expect(mockMarkConversationEnded).toHaveBeenCalledWith('gone');
    expect(mockPollAgentConversationRows).toHaveBeenCalledTimes(1);
  });

  it('runs the agent pass even when there are no conversation rows', async () => {
    mockListConversations.mockReturnValue([]);
    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(mockPollAgentConversationRows).toHaveBeenCalledWith(expect.objectContaining({ legacyKnown: true }));
  });

  it('names the Herdr error first when Herdr is the backend that did not answer (PAN-7053)', async () => {
    goneRow();
    mockHostBackend.mockResolvedValue('herdr');
    mockListHerdrAgents.mockRejectedValue(new Error('connect ECONNREFUSED herdr.sock'));
    mockGetRuntimeCensusSnapshot.mockReturnValue({ error: 'spawn tmux ENOENT' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();

    expect(log).toHaveBeenCalledWith(
      '[conversation-lifecycle] skipped tick: backend did not answer (herdr error=connect ECONNREFUSED herdr.sock; census error=spawn tmux ENOENT)',
    );
  });

  it('logs a skipped tick at most once per five minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
    goneRow();
    mockRepairStaleConversationRows.mockResolvedValue({ ran: false, ended: 0, skipped: 'census-unknown' });
    mockGetRuntimeCensusSnapshot.mockReturnValue({ error: 'list-panes timed out' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const skipped = () => log.mock.calls.filter(([line]) => String(line).includes('skipped tick')).length;
    const { pollConversations } = await import('../conversation-lifecycle.js');

    await pollConversations();
    await pollConversations();
    expect(skipped()).toBe(1);
    expect(log).toHaveBeenCalledWith(
      '[conversation-lifecycle] skipped tick: boot repair not run (census-unknown) (census error=list-panes timed out)',
    );

    vi.setSystemTime(new Date('2026-12-01T12:04:59.000Z'));
    await pollConversations();
    expect(skipped()).toBe(1);

    vi.setSystemTime(new Date('2026-12-01T12:05:00.000Z'));
    await pollConversations();
    expect(skipped()).toBe(2);
    expect(mockMarkConversationEnded).not.toHaveBeenCalled();
  });
});
