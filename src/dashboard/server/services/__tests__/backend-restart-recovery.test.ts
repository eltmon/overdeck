/**
 * PAN-5091: the terminal-backend restart recovery offer. The snapshot of live
 * conversations at the loss, the settle at the restore, the skip rules, and
 * Resume all (one at a time, waiting under memory pressure). PAN-5342: the
 * offer a safe shutdown seeds, with agents resumed after the conversations.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BackendRestartItemDetails, BackendRestartPressure } from '@overdeck/contracts';

import { assessMemoryPressure, type MemoryPressureBand } from '../../../../lib/cloister/memory-governor.js';
import {
  ADMIT_ALL_ENV,
  PRESSURE_WAIT_MS,
  RESTART_EXIT_WINDOW_MS,
  _resetBackendRestartRecoveryForTests,
  answerBackendRestartRecovery,
  dismissBackendRestartRecovery,
  getBackendRestartRecoverySnapshot,
  noteBackendLost,
  noteBackendRestored,
  restartRecoveryEnvOverrides,
  startBackendRestartRecovery,
  startBackendRestartResumeAll,
  stopBackendRestartResumeAll,
  seedRebootOffer,
  seedShutdownOffer,
  type BackendRestartRecoveryDeps,
  type RecoveryConversationRow,
} from '../backend-restart-recovery.js';
import { setIssueStatesReader, type KnownIssueState } from '../../../../lib/cloister/issue-state-index.js';
import type { RestartCandidates } from '../restart-recovery/candidates.js';
import type { PersistedOffer } from '../restart-recovery/offer-store.js';
import type { PreviousRunVerdict } from '../restart-recovery/run-marker.js';
import type { ResumeCause } from '../../../../lib/resume-contract.js';

// PAN-8335: a test can turn the host into Windows: its reading, no CPU PSI, no load.
const windows = vi.hoisted(() => ({ reading: null as { totalBytes: number; freeBytes: number } | null }));
vi.mock('../proc-memory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../proc-memory.js')>();
  return {
    ...actual,
    readProcMemory: async () => (windows.reading
      ? actual.windowsMemorySnapshot(windows.reading.totalBytes, windows.reading.freeBytes)
      : actual.readProcMemory()),
  };
});
vi.mock('../../../../lib/system-health/cpu-psi.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/system-health/cpu-psi.js')>();
  return { ...actual, readCpuPsi: async () => (windows.reading ? { someAvg10: null, someAvg60: null } : actual.readCpuPsi()) };
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, platform: () => (windows.reading ? 'win32' : actual.platform()) };
});

// PAN-5836: the real governor never reads the host; a forgotten merge in
// startBackendRestartRecovery would otherwise be caught only on a loaded
// runner. Existing tests pass their own pressureBand through w.deps and are
// unaffected.
vi.mock('../../../../lib/cloister/memory-governor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/memory-governor.js')>()),
  assessMemoryPressure: vi.fn(async () => ({ band: 'hard' })),
}));
// PAN-6224: Resume all drives handleConversationResume for claude-code rows;
// the resume surface wait would otherwise poll a blank screen for 20s of real
// time since this file's capturePane mock returns ''.
vi.mock('../../../../lib/overdeck/claude-readiness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/claude-readiness.js')>()),
  waitForClaudeResumeSurface: vi.fn(async () => ({ kind: 'composer' as const })),
  confirmClaudeSurvivedResume: vi.fn(async () => undefined),
}));
import type { ShutdownStoppedSession } from '../../../../lib/shutdown/drain-record.js';

const NOW = Date.parse('2026-11-06T09:13:00.000Z');

function row(name: string, overrides: Partial<RecoveryConversationRow> = {}): RecoveryConversationRow {
  return {
    name,
    tmuxSession: `conv-${name}`,
    title: `Title ${name}`,
    status: 'active',
    endedAt: null,
    archivedAt: null,
    origin: 'local',
    releasedTo: null,
    ...overrides,
  };
}

interface World {
  rows: Map<string, RecoveryConversationRow>;
  live: Set<string> | null;
  paused: Set<string>;
  held: Set<string>;
  stopped: Map<string, number>;
  bands: MemoryPressureBand[];
  resumed: string[];
  causes: ResumeCause[];
  /** Conversations resumed without the resume message, and the settled ones (PAN-6884). */
  silent: string[];
  settled: Set<string>;
  /** Settled by the idle sweep only (PAN-7512). */
  idleSettled: Set<string>;
  /** Issues known to be closed (PAN-7478). */
  closed: Set<string>;
  /** Agents with a state file; `liveAgents` null means the inventory did not answer. */
  agentStates: Set<string>;
  liveAgents: Set<string> | null;
  resumedAgents: Array<{ id: string; message: string | undefined; resumeCause: ResumeCause }>;
  /** Display facts the describe deps answer, by name or agent id. */
  details: Map<string, BackendRestartItemDetails>;
  pressure: BackendRestartPressure | null;
  /** What loadOffer answers at boot, and every saveOffer call in order. */
  persisted: PersistedOffer | null;
  saved: Array<PersistedOffer | null>;
  /** The boot's run-marker verdict, candidates and shutdown record. */
  verdict: PreviousRunVerdict;
  candidates: RestartCandidates;
  shutdownRecord: boolean;
  runMarkerCalls: number;
  deps: BackendRestartRecoveryDeps;
}

function world(rows: RecoveryConversationRow[]): World {
  const w = {
    rows: new Map(rows.map((r) => [r.name, r])),
    live: new Set<string>(),
    paused: new Set<string>(),
    held: new Set<string>(),
    stopped: new Map<string, number>(),
    bands: [] as MemoryPressureBand[],
    resumed: [] as string[],
    causes: [] as ResumeCause[],
    silent: [] as string[],
    settled: new Set<string>(),
    idleSettled: new Set<string>(),
    closed: new Set<string>(),
    agentStates: new Set<string>(),
    liveAgents: new Set<string>(),
    resumedAgents: [] as World['resumedAgents'],
    details: new Map<string, BackendRestartItemDetails>(),
    pressure: null,
    persisted: null,
    saved: [] as Array<PersistedOffer | null>,
    verdict: { unclean: false, reason: 'no-marker' },
    candidates: { conversations: [], agents: [], notListed: [] },
    shutdownRecord: false,
    runMarkerCalls: 0,
  } as World;
  w.deps = {
    listConversations: () => [...w.rows.values()],
    getConversation: (name) => w.rows.get(name) ?? null,
    liveSessions: async () => (w.live ? new Set(w.live) : null),
    isPaused: (session) => w.paused.has(session),
    isHeld: (name) => w.held.has(name),
    stoppedSince: (name, since) => (w.stopped.get(name) ?? -Infinity) >= since,
    pressureBand: async () => w.bands.shift() ?? 'ok',
    settledNames: (names, options) => new Set(names.filter((name) => w.settled.has(name) || (!options?.exceptIdle && w.idleSettled.has(name)))),
    closedIssues: async (ids) => new Set(ids.filter((id) => w.closed.has(id))),
    resume: async (name, cause, sendResumeMessage) => {
      w.resumed.push(name);
      if (!sendResumeMessage) w.silent.push(name);
      w.causes.push(cause);
      const r = w.rows.get(name);
      if (r) w.live?.add(r.tmuxSession);
      return { status: 200, body: { name, status: 'active', reattached: false } };
    },
    liveAgentIds: async () => (w.liveAgents ? new Set(w.liveAgents) : null),
    hasAgentState: (id) => w.agentStates.has(id),
    resumeAgent: async (id, message, opts) => {
      w.resumedAgents.push({ id, message, resumeCause: opts.resumeCause });
      w.liveAgents?.add(id);
      return { success: true };
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    describeConversation: async (name) => w.details.get(name) ?? {},
    describeAgent: async (id) => w.details.get(id) ?? {},
    pressureNow: async () => w.pressure,
    loadOffer: async () => w.persisted,
    saveOffer: async (offer) => {
      w.saved.push(offer);
    },
    isShutdownRecordPresent: () => w.shutdownRecord,
    startRunMarker: async () => {
      w.runMarkerCalls += 1;
      return w.verdict;
    },
    selectCandidates: async () => w.candidates,
  };
  return w;
}

/** The fakes without `closedIssues`, so that the service reads the dashboard's own issue states. */
function onlyRealIssueStates(w: World): Partial<BackendRestartRecoveryDeps> {
  const { closedIssues: _, ...rest } = w.deps;
  return rest;
}

/** The backend goes down and comes back; every recorded conversation's harness is gone. */
async function restart(w: World): Promise<void> {
  noteBackendLost();
  w.live = new Set();
  noteBackendRestored();
  await vi.advanceTimersByTimeAsync(0);
}

async function offeredNames(): Promise<string[]> {
  return (await getBackendRestartRecoverySnapshot()).conversations.map((c) => c.name);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  _resetBackendRestartRecoveryForTests();
});

afterEach(() => {
  _resetBackendRestartRecoveryForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the snapshot of live conversations at the restart', () => {
  it('records active conv- rows and rows ended within the window, and offers those the restart left stopped', async () => {
    const w = world([
      row('a'),
      row('b', { status: 'ended', endedAt: new Date(NOW - 5_000).toISOString() }),
      row('old', { status: 'ended', endedAt: new Date(NOW - RESTART_EXIT_WINDOW_MS - 1).toISOString() }),
      row('agent-pan-1', { tmuxSession: 'agent-pan-1' }),
      row('gone', { archivedAt: new Date(NOW - 1).toISOString() }),
    ]);
    startBackendRestartRecovery(w.deps);
    await restart(w);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations).toEqual([{ name: 'a', title: 'Title a' }, { name: 'b', title: 'Title b' }]);
    expect(snapshot.lostAt).toBe(new Date(NOW).toISOString());
    expect(snapshot.run).toBeNull();
  });

  it('offers nothing while the backend is still down', async () => {
    const w = world([row('a')]);
    startBackendRestartRecovery(w.deps);
    noteBackendLost();
    expect(await offeredNames()).toEqual([]);
    noteBackendRestored();
    w.live = new Set();
    expect(await offeredNames()).toEqual(['a']);
  });

  it('a stream blip that leaves every conversation live offers nothing, and a later death is never offered', async () => {
    const w = world([row('a'), row('b')]);
    w.live = new Set(['conv-a', 'conv-b']);
    startBackendRestartRecovery(w.deps);
    noteBackendLost();
    noteBackendRestored();
    await vi.advanceTimersByTimeAsync(0);
    expect(await offeredNames()).toEqual([]);

    w.live.delete('conv-a');
    expect(await offeredNames()).toEqual([]);
  });

  it('waits to settle until the backend answers the liveness read', async () => {
    const w = world([row('a')]);
    startBackendRestartRecovery(w.deps);
    noteBackendLost();
    w.live = null;
    noteBackendRestored();
    await vi.advanceTimersByTimeAsync(0);
    expect(await offeredNames()).toEqual([]);
    w.live = new Set();
    expect(await offeredNames()).toEqual(['a']);
  });

  it('a second loss before the operator acts joins one offer', async () => {
    const w = world([row('a')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    w.rows.set('b', row('b'));
    await restart(w);
    expect(await offeredNames()).toEqual(['a', 'b']);
  });
});

describe('a second restart is a new incident', () => {
  it('offers a conversation resumed after the first restart when a second restart stops it again', async () => {
    const w = world([row('a'), row('p')]);
    // A resume marks the row active again, as handleConversationResume does.
    const resume = w.deps.resume;
    w.deps.resume = async (name, cause) => {
      w.rows.set(name, row(name));
      return resume(name, cause);
    };
    startBackendRestartRecovery(w.deps);
    await restart(w);
    // The lifecycle poll ends both rows; the operator pauses p and resumes the rest.
    w.rows.set('a', row('a', { status: 'ended', endedAt: new Date(NOW + 10_000).toISOString() }));
    w.rows.set('p', row('p', { status: 'ended', endedAt: new Date(NOW + 10_000).toISOString() }));
    w.paused.add('conv-p');
    expect(await offeredNames()).toEqual(['a']);
    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.resumed).toEqual(['a']);

    // An hour later the backend restarts again; the poll ends `a` with a new ended_at.
    vi.setSystemTime(NOW + 60 * 60_000);
    await restart(w);
    w.rows.set('a', row('a', { status: 'ended', endedAt: new Date(NOW + 60 * 60_000 + 10_000).toISOString() }));
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a']);
    expect(snapshot.lostAt).toBe(new Date(NOW + 60 * 60_000).toISOString());
    // The first incident's run summary is gone.
    expect(snapshot.run).toBeNull();
  });
});

describe('the offer leaves out what Resume all must not resume', () => {
  it('drops resumed, archived, released, paused, held and stopped-on-purpose conversations for good', async () => {
    const w = world(['live', 'archived', 'stopped', 'paused', 'held', 'released', 'ok'].map((name) => row(name)));
    startBackendRestartRecovery(w.deps);
    await restart(w);
    expect(await offeredNames()).toHaveLength(7);

    w.live!.add('conv-live');
    w.rows.set('archived', row('archived', { archivedAt: new Date().toISOString() }));
    w.stopped.set('stopped', Date.now());
    w.paused.add('conv-paused');
    w.held.add('held');
    w.rows.set('released', row('released', { releasedTo: 'env-desk' }));
    expect(await offeredNames()).toEqual(['ok']);

    // Lifting the pause or the hold does not bring them back: no invisible offer lingers.
    w.paused.clear();
    w.held.clear();
    w.live!.delete('conv-live');
    expect(await offeredNames()).toEqual(['ok']);
  });

  it('a stop recorded just before the loss still counts as on purpose', async () => {
    const w = world([row('a', { status: 'ended', endedAt: new Date(NOW - 2_000).toISOString() })]);
    w.stopped.set('a', NOW - 2_000);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    expect(await offeredNames()).toEqual([]);
  });

  it('a row ended again after the offer saw it ended counts as stopped on purpose (a stop from another process)', async () => {
    const w = world([row('a'), row('b')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    // The lifecycle poll ends both rows after the restore; the offer sees that once.
    const polledAt = new Date(NOW + 10_000).toISOString();
    w.rows.set('a', row('a', { status: 'ended', endedAt: polledAt }));
    w.rows.set('b', row('b', { status: 'ended', endedAt: polledAt }));
    expect(await offeredNames()).toEqual(['a', 'b']);
    // `pan flywheel pause` in a CLI process ends `a` again.
    w.rows.set('a', row('a', { status: 'ended', endedAt: new Date(NOW + 60_000).toISOString() }));
    expect(await offeredNames()).toEqual(['b']);
  });

  it('never records a conversation owned by another machine', async () => {
    const w = world([row('a'), row('vault', { origin: 'vault' }), row('released', { releasedTo: 'env-desk' })]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    expect(await offeredNames()).toEqual(['a']);
  });

  it('dismiss drops the offer', async () => {
    const w = world([row('a')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    dismissBackendRestartRecovery();
    expect(await getBackendRestartRecoverySnapshot()).toEqual({ lostAt: null, cause: 'backend-restart', conversations: [], agents: [], idle: [], stopped: null, run: null, notListed: [], pressure: null });
  });
});

describe('Resume all', () => {
  it('resumes one conversation at a time through the resume door, then clears the offer', async () => {
    const w = world([row('a'), row('b'), row('c')]);
    let inFlight = 0;
    let maxInFlight = 0;
    const resume = w.deps.resume;
    w.deps.resume = async (name, cause) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      inFlight--;
      return resume(name, cause);
    };
    startBackendRestartRecovery(w.deps);
    await restart(w);

    expect(await startBackendRestartResumeAll()).toEqual({ started: true, conversations: 3 });
    expect(await startBackendRestartResumeAll()).toEqual({ started: false, reason: 'running' });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(w.resumed).toEqual(['a', 'b', 'c']);
    expect(maxInFlight).toBe(1);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations).toEqual([]);
    expect(snapshot.run?.state).toBe('done');
    expect(snapshot.run?.results.map((r) => r.outcome)).toEqual(['resumed', 'resumed', 'resumed']);
    expect(await startBackendRestartResumeAll()).toEqual({ started: false, reason: 'nothing-to-resume' });
  });

  it('skips a paused conversation, even one paused after Resume all started', async () => {
    const w = world([row('a'), row('b'), row('c')]);
    w.paused.add('conv-a');
    w.bands = ['hard'];
    startBackendRestartRecovery(w.deps);
    await restart(w);

    expect(await startBackendRestartResumeAll()).toEqual({ started: true, conversations: 2 });
    // Paused while the run waits for memory: re-checked before its resume.
    w.paused.add('conv-b');
    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);

    expect(w.resumed).toEqual(['c']);
    const results = (await getBackendRestartRecoverySnapshot()).run?.results;
    expect(results).toEqual([
      { name: 'b', outcome: 'skipped', reason: 'paused' },
      { name: 'c', outcome: 'resumed' },
    ]);
  });

  it('waits while memory pressure is high before each resume', async () => {
    const w = world([row('a'), row('b')]);
    w.bands = ['hard', 'soft', 'ok', 'hard', 'ok'];
    startBackendRestartRecovery(w.deps);
    await restart(w);

    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.resumed).toEqual([]);
    expect((await getBackendRestartRecoverySnapshot()).run).toMatchObject({ state: 'running', waitingForPressure: true });

    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);
    expect(w.resumed).toEqual([]);
    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);
    expect(w.resumed).toEqual(['a']);
    expect((await getBackendRestartRecoverySnapshot()).run).toMatchObject({ waitingForPressure: true });

    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);
    expect(w.resumed).toEqual(['a', 'b']);
    expect((await getBackendRestartRecoverySnapshot()).run).toMatchObject({ state: 'done', waitingForPressure: false });
  });

  it('waits with little memory on Windows and resumes with enough, through the real governor (PAN-8335)', async () => {
    const actual = await vi.importActual<typeof import('../../../../lib/cloister/memory-governor.js')>('../../../../lib/cloister/memory-governor.js');
    vi.mocked(assessMemoryPressure).mockImplementation(actual.assessMemoryPressure);
    const { hardBytes, recoveryBytes } = actual.readGovernorReserves();
    const enough = recoveryBytes + 1024 ** 3;
    actual.resetGovernorModeForTests();
    windows.reading = { totalBytes: 2 * enough, freeBytes: hardBytes / 2 };
    try {
      const w = world([row('a')]);
      const { pressureBand: _stub, ...withRealGovernor } = w.deps;
      startBackendRestartRecovery(withRealGovernor);
      await restart(w);

      await startBackendRestartResumeAll();
      await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS * 3);
      expect(w.resumed).toEqual([]);
      expect((await getBackendRestartRecoverySnapshot()).run).toMatchObject({ waitingForPressure: true });

      windows.reading = { totalBytes: 2 * enough, freeBytes: enough };
      await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);
      expect(w.resumed).toEqual(['a']);
    } finally {
      windows.reading = null;
      actual.resetGovernorModeForTests();
      vi.mocked(assessMemoryPressure).mockImplementation(async () => ({ band: 'hard' }) as never);
    }
  });

  it('reports a refused resume as failed and keeps that conversation offered', async () => {
    const w = world([row('a'), row('b')]);
    const resume = w.deps.resume;
    w.deps.resume = async (name, cause) => (name === 'a'
      ? { status: 409, body: { error: 'Continued on desk; this copy is read-only' } }
      : resume(name, cause));
    startBackendRestartRecovery(w.deps);
    await restart(w);

    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.run?.results).toEqual([
      { name: 'a', outcome: 'failed', reason: 'Continued on desk; this copy is read-only' },
      { name: 'b', outcome: 'resumed' },
    ]);
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a']);
  });

  it('dismiss cancels a run that waits on pressure, before its next resume', async () => {
    const w = world([row('a'), row('b')]);
    w.bands = ['hard', 'hard', 'hard'];
    startBackendRestartRecovery(w.deps);
    await restart(w);

    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);
    dismissBackendRestartRecovery();
    await vi.advanceTimersByTimeAsync(10 * PRESSURE_WAIT_MS);

    expect(w.resumed).toEqual([]);
    expect(await getBackendRestartRecoverySnapshot()).toEqual({ lostAt: null, cause: 'backend-restart', conversations: [], agents: [], idle: [], stopped: null, run: null, notListed: [], pressure: null });
    expect(await startBackendRestartResumeAll()).toEqual({ started: false, reason: 'nothing-to-resume' });
  });

  it('only one of two concurrent Resume all requests starts a run', async () => {
    const w = world([row('a'), row('b')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);

    const [first, second] = await Promise.all([startBackendRestartResumeAll(), startBackendRestartResumeAll()]);
    expect([first, second]).toEqual([{ started: true, conversations: 2 }, { started: false, reason: 'running' }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(w.resumed).toEqual(['a', 'b']);
  });

  it('a failed governor check waits and asks again instead of resuming', async () => {
    const w = world([row('a')]);
    let calls = 0;
    w.deps.pressureBand = async () => {
      calls++;
      if (calls === 1) throw new Error('/proc/pressure unreadable');
      return 'ok';
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    startBackendRestartRecovery(w.deps);
    await restart(w);

    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.resumed).toEqual([]);
    expect((await getBackendRestartRecoverySnapshot()).run).toMatchObject({ waitingForPressure: true });
    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);
    expect(w.resumed).toEqual(['a']);
  });

  it('a failed resume whose row comes up and ends again later stays offered', async () => {
    const w = world([row('a')]);
    w.deps.resume = async (name, cause) => {
      w.resumed.push(name);
      return { status: 500, body: { error: 'runtime not ready' } };
    };
    startBackendRestartRecovery(w.deps);
    await restart(w);
    w.rows.set('a', row('a', { status: 'ended', endedAt: new Date(NOW + 10_000).toISOString() }));
    expect(await offeredNames()).toEqual(['a']);

    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);
    // The pane came up and died: the lifecycle poll ends the row with a new ended_at.
    w.rows.set('a', row('a', { status: 'ended', endedAt: new Date(NOW + 90_000).toISOString() }));
    expect(await offeredNames()).toEqual(['a']);
    // A later change is a stop again.
    w.rows.set('a', row('a', { status: 'ended', endedAt: new Date(NOW + 200_000).toISOString() }));
    expect(await offeredNames()).toEqual([]);
  });

  it('never resumes anything on its own', async () => {
    const w = world([row('a')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    await vi.advanceTimersByTimeAsync(10 * PRESSURE_WAIT_MS);
    expect(w.resumed).toEqual([]);
    expect(await offeredNames()).toEqual(['a']);
  });
});

function stopped(kind: ShutdownStoppedSession['kind'], id: string, overrides: Partial<ShutdownStoppedSession> = {}): ShutdownStoppedSession {
  return kind === 'conversation'
    ? { kind, id: `conv-${id}`, name: id, label: `Title ${id}`, wasWorking: true, ...overrides }
    : { kind, id, issueId: id.replace(/^agent-/, '').toUpperCase(), label: `Agent ${id}`, wasWorking: false, ...overrides };
}

describe('the offer a safe shutdown seeds (PAN-5342)', () => {
  it('lists the mid-turn conversations and every agent, with cause shutdown', async () => {
    const w = world([
      row('a', { status: 'ended', endedAt: new Date(NOW - 1_000).toISOString() }),
      row('idle', { status: 'ended', endedAt: new Date(NOW - 1_000).toISOString() }),
    ]);
    w.agentStates = new Set(['agent-pan-1', 'agent-pan-2']);
    // The drain's own stops left stop marks on both conversations.
    w.stopped.set('a', NOW - 1_000);
    w.stopped.set('idle', NOW - 1_000);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([
      stopped('conversation', 'a'),
      stopped('conversation', 'idle', { wasWorking: false }),
      stopped('agent', 'agent-pan-1'),
      stopped('agent', 'agent-pan-2', { issueId: undefined }),
    ]);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot).toEqual({
      lostAt: new Date(NOW).toISOString(),
      cause: 'shutdown',
      conversations: [{ name: 'a', title: 'Title a' }],
      agents: [
        { id: 'agent-pan-1', issueId: 'PAN-1', label: 'Agent agent-pan-1' },
        { id: 'agent-pan-2', issueId: null, label: 'Agent agent-pan-2' },
      ],
      idle: [{ name: 'idle', title: 'Title idle' }],
      stopped: { total: 4, interrupted: 3, idle: 1, settled: 0 },
      run: null,
      notListed: [],
      pressure: null,
    });
  });

  describe('work on a closed issue is finished (PAN-7478)', () => {
    const closedWorld = (): World => {
      const endedAt = new Date(NOW - 1_000).toISOString();
      const w = world(['open', 'done', 'idle-done', 'none'].map((name) => row(name, { status: 'ended', endedAt, issueId: { open: 'PAN-1', done: 'pan-2', 'idle-done': 'PAN-2' }[name] ?? null })));
      w.agentStates = new Set(['agent-pan-1', 'agent-pan-2']);
      return w;
    };
    const seed = (): void => seedShutdownOffer([
      stopped('conversation', 'open'), stopped('conversation', 'done'), stopped('conversation', 'none'),
      stopped('conversation', 'idle-done', { wasWorking: false }),
      stopped('agent', 'agent-pan-1'), stopped('agent', 'agent-pan-2', { issueId: 'PAN-2' }),
    ]);

    it('leaves the offer, and the dialog says why', async () => {
      const w = closedWorld();
      const unregister = setIssueStatesReader((ids) => new Map(ids.map((id): [string, KnownIssueState] => [id, id === 'PAN-2' ? 'closed' : 'open'])));
      startBackendRestartRecovery(onlyRealIssueStates(w));
      seed();
      const snapshot = await getBackendRestartRecoverySnapshot();
      unregister();
      expect([snapshot.conversations.map((c) => c.name), snapshot.agents.map((a) => a.id), snapshot.idle]).toEqual([['open', 'none'], ['agent-pan-1'], []]);
      expect(snapshot.notListed).toEqual([
        { id: 'done', kind: 'conversation', label: 'Title done', reason: 'its issue is closed' },
        { id: 'idle-done', kind: 'conversation', label: 'Title idle-done', reason: 'its issue is closed' },
        { id: 'agent-pan-2', kind: 'agent', label: 'Agent agent-pan-2', reason: 'its issue is closed' },
      ]);
    });

    it('is offered for every cause only while its issue is not closed', async () => {
      const w = world([row('done', { issueId: 'PAN-2' }), row('a')]);
      startBackendRestartRecovery(w.deps);
      await restart(w);
      expect(await offeredNames()).toEqual(['done', 'a']);
      w.closed.add('PAN-2');
      expect(await offeredNames()).toEqual(['a']);
    });

    it.each([
      ['nobody knows the issue', () => new Map<string, KnownIssueState>([['PAN-2', 'unknown']])],
      ['the reader fails', () => { throw new Error('not ready'); }],
    ])('stays offered when %s, and no tracker is asked', async (_name, reader) => {
      const w = closedWorld();
      const fetched = vi.spyOn(globalThis, 'fetch');
      const asked = vi.fn(reader);
      const unregister = setIssueStatesReader(asked);
      startBackendRestartRecovery(onlyRealIssueStates(w));
      seed();
      const snapshot = await getBackendRestartRecoverySnapshot();
      unregister();
      expect([snapshot.conversations.length, snapshot.agents.length, snapshot.idle?.length]).toEqual([3, 2, 1]);
      expect(fetched).not.toHaveBeenCalled();
      // Without this the issue service reads a missing issue from its tracker in the background.
      expect(asked).toHaveBeenCalledWith(expect.any(Array), { heldOnly: true });
    });

    it('offers nothing from an offer that was dismissed while the issues were looked up', async () => {
      const w = closedWorld();
      let answer = (_closed: ReadonlySet<string>): void => undefined;
      w.deps.closedIssues = () => new Promise((resolve) => { answer = resolve; });
      startBackendRestartRecovery(w.deps);
      seed();
      const reading = getBackendRestartRecoverySnapshot();
      await vi.advanceTimersByTimeAsync(0);
      dismissBackendRestartRecovery();
      answer(new Set());
      expect(await reading).toMatchObject({ lostAt: null, conversations: [], agents: [], idle: [] });
    });
  });

  it('merges the conversations an earlier offer still holds', async () => {
    const w = world([row('old')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    expect(await offeredNames()).toEqual(['old']);
    // A day later a shutdown stops a conversation started since.
    vi.setSystemTime(NOW + 24 * 60 * 60_000);
    w.rows.set('a', row('a', { status: 'ended', endedAt: new Date(NOW + 24 * 60 * 60_000).toISOString() }));

    seedShutdownOffer([stopped('conversation', 'a')]);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.cause).toBe('shutdown');
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['old', 'a']);
  });

  it('offers agents alone, and drops a conversation stopped again after the offer', async () => {
    const endedAt = new Date(NOW - 1_000).toISOString();
    const w = world([row('a', { status: 'ended', endedAt })]);
    w.agentStates = new Set(['agent-pan-1']);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('conversation', 'a'), stopped('agent', 'agent-pan-1')]);
    expect(await offeredNames()).toEqual(['a']);

    w.rows.set('a', row('a', { status: 'ended', endedAt: new Date(NOW + 5_000).toISOString() }));
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations).toEqual([]);
    expect(snapshot.agents.map((a) => a.id)).toEqual(['agent-pan-1']);
    expect(snapshot.lostAt).toBe(new Date(NOW).toISOString());
  });

  it('lists the Flywheel the drain stopped between ticks, apart from other idle conversations (PAN-5671)', async () => {
    const endedAt = new Date(NOW - 1_000).toISOString();
    const w = world([
      row('conv-flywheel', { tmuxSession: 'conv-flywheel', title: 'Flywheel', status: 'ended', endedAt }),
      row('idle', { status: 'ended', endedAt }),
    ]);
    w.stopped.set('conv-flywheel', NOW - 1_000);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([
      stopped('conversation', 'idle', { wasWorking: false }),
      { kind: 'conversation', id: 'conv-flywheel', name: 'conv-flywheel', label: 'Flywheel', wasWorking: false },
    ]);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.cause).toBe('shutdown');
    expect(snapshot.conversations).toEqual([{ name: 'conv-flywheel', title: 'Flywheel' }]);
    expect(snapshot.idle?.map((c) => c.name)).toEqual(['idle']);
    // Offered, never resumed on its own.
    await vi.advanceTimersByTimeAsync(10 * PRESSURE_WAIT_MS);
    expect(w.resumed).toEqual([]);
  });

  it('seeds nothing when the drain stopped only settled conversations', async () => {
    const w = world([row('idle', { status: 'ended', endedAt: new Date(NOW).toISOString() })]);
    w.settled.add('idle');
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('conversation', 'idle', { wasWorking: false })]);
    expect(await getBackendRestartRecoverySnapshot()).toEqual({ lostAt: null, cause: 'backend-restart', conversations: [], agents: [], idle: [], stopped: null, run: null, notListed: [], pressure: null });
  });

  it('drops an agent whose pane runs again or whose state is gone, and keeps it when the inventory does not answer', async () => {
    const w = world([]);
    w.agentStates = new Set(['agent-pan-1', 'agent-pan-2']);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('agent', 'agent-pan-1'), stopped('agent', 'agent-pan-2'), stopped('agent', 'agent-pan-3')]);

    w.liveAgents = null;
    expect((await getBackendRestartRecoverySnapshot()).agents.map((a) => a.id)).toEqual(['agent-pan-1', 'agent-pan-2']);
    w.liveAgents = new Set(['agent-pan-1']);
    expect((await getBackendRestartRecoverySnapshot()).agents.map((a) => a.id)).toEqual(['agent-pan-2']);
  });

  it('Resume all resumes the conversations as the operator, then each agent with resume cause operator', async () => {
    const w = world([row('a', { status: 'ended', endedAt: new Date(NOW).toISOString() })]);
    w.agentStates = new Set(['agent-pan-1', 'agent-pan-2']);
    w.bands = ['ok', 'hard', 'ok'];
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('conversation', 'a'), stopped('agent', 'agent-pan-1'), stopped('agent', 'agent-pan-2')]);

    expect(await startBackendRestartResumeAll()).toEqual({ started: true, conversations: 1, agents: 2 });
    await vi.advanceTimersByTimeAsync(0);
    // The second resume waits for memory pressure to fall.
    expect(w.resumed).toEqual(['a']);
    expect(w.causes).toEqual(['operator']);
    expect(w.resumedAgents).toEqual([]);
    expect((await getBackendRestartRecoverySnapshot()).run).toMatchObject({ state: 'running', waitingForPressure: true });

    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);
    expect(w.resumedAgents).toEqual([
      { id: 'agent-pan-1', message: undefined, resumeCause: 'operator' },
      { id: 'agent-pan-2', message: undefined, resumeCause: 'operator' },
    ]);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.run?.results).toEqual([
      { name: 'a', outcome: 'resumed' },
      { name: 'agent-pan-1', outcome: 'resumed' },
      { name: 'agent-pan-2', outcome: 'resumed' },
    ]);
    expect(snapshot.run?.state).toBe('done');
    expect(snapshot.agents).toEqual([]);
    expect(snapshot.conversations).toEqual([]);
  });

  it('reports an agent that runs again by the time its turn comes as already-running, and one whose state is gone as skipped', async () => {
    const w = world([]);
    w.agentStates = new Set(['agent-pan-1', 'agent-pan-2', 'agent-pan-3']);
    w.bands = ['hard'];
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('agent', 'agent-pan-1'), stopped('agent', 'agent-pan-2'), stopped('agent', 'agent-pan-3')]);

    expect(await startBackendRestartResumeAll()).toEqual({ started: true, conversations: 0, agents: 3 });
    // While the run waits on pressure, agent-pan-1 comes back and agent-pan-2's state is removed.
    w.liveAgents?.add('agent-pan-1');
    w.agentStates.delete('agent-pan-2');
    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);

    expect(w.resumedAgents.map((a) => a.id)).toEqual(['agent-pan-3']);
    expect((await getBackendRestartRecoverySnapshot()).run?.results).toEqual([
      { name: 'agent-pan-1', outcome: 'already-running' },
      { name: 'agent-pan-2', outcome: 'skipped', reason: 'not found' },
      { name: 'agent-pan-3', outcome: 'resumed' },
    ]);
  });

  it('reports a refused agent resume as failed and keeps that agent offered', async () => {
    const w = world([]);
    w.agentStates = new Set(['agent-pan-1']);
    w.deps.resumeAgent = async () => ({ success: false, error: 'Cannot resume agent-pan-1: troubled' });
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('agent', 'agent-pan-1')]);

    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.run?.results).toEqual([{ name: 'agent-pan-1', outcome: 'failed', reason: 'Cannot resume agent-pan-1: troubled' }]);
    expect(snapshot.agents.map((a) => a.id)).toEqual(['agent-pan-1']);
  });

  it('a terminal-backend restart after the shutdown offer carries its agents and cause into the new incident', async () => {
    const w = world([row('b')]);
    w.agentStates = new Set(['agent-pan-1']);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('agent', 'agent-pan-1')]);

    vi.setSystemTime(NOW + 60_000);
    await restart(w);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.cause).toBe('shutdown');
    expect(snapshot.lostAt).toBe(new Date(NOW + 60_000).toISOString());
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['b']);
    expect(snapshot.agents.map((a) => a.id)).toEqual(['agent-pan-1']);
  });

  it('a terminal-backend restart with only carried agents keeps the offer', async () => {
    const w = world([]);
    w.agentStates = new Set(['agent-pan-1']);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('agent', 'agent-pan-1')]);
    await restart(w);
    expect((await getBackendRestartRecoverySnapshot()).agents.map((a) => a.id)).toEqual(['agent-pan-1']);
  });

  it('a terminal-backend restart resumes conversations with resume cause system', async () => {
    const w = world([row('a')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.causes).toEqual(['system']);
  });

  it('never resumes anything on its own', async () => {
    const w = world([]);
    w.agentStates = new Set(['agent-pan-1']);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('agent', 'agent-pan-1')]);
    await vi.advanceTimersByTimeAsync(10 * PRESSURE_WAIT_MS);
    expect(w.resumedAgents).toEqual([]);
  });
});

describe('the idle conversations a safe shutdown stopped (PAN-6884)', () => {
  const ended = { status: 'ended' as const, endedAt: new Date(NOW - 1_000).toISOString() };

  function shutdownWorld(): World {
    const w = world([row('busy', ended), row('idle', ended), row('settled', ended)]);
    w.settled.add('settled');
    startBackendRestartRecovery(w.deps);
    return w;
  }
  const drained = () => [
    stopped('conversation', 'busy'),
    stopped('conversation', 'idle', { wasWorking: false }),
    stopped('conversation', 'settled', { wasWorking: false }),
  ];
  const idleNames = async () => (await getBackendRestartRecoverySnapshot()).idle?.map((c) => c.name);

  it('Resume all leaves the idle conversation offered and never resumes it', async () => {
    const w = shutdownWorld();
    seedShutdownOffer(drained());
    expect(await startBackendRestartResumeAll()).toEqual({ started: true, conversations: 1 });
    await vi.advanceTimersByTimeAsync(10 * PRESSURE_WAIT_MS);
    expect(w.resumed).toEqual(['busy']);
    expect(w.silent).toEqual([]);
    expect(await idleNames()).toEqual(['idle']);
    // With only idle conversations left, a bare Resume all has nothing to do.
    expect(await startBackendRestartResumeAll()).toEqual({ started: false, reason: 'nothing-to-resume' });
  });

  it('a selection that names the idle conversation resumes it last, without the resume message', async () => {
    const w = shutdownWorld();
    seedShutdownOffer(drained());
    expect(await startBackendRestartResumeAll({ conversations: ['busy'], idle: ['idle'] })).toEqual({ started: true, conversations: 1, idle: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(w.resumed).toEqual(['busy', 'idle']);
    expect(w.silent).toEqual(['idle']);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.run?.idle?.map((c) => c.name)).toEqual(['idle']);
    // The offer is empty now; the counts stay for the finished dialog.
    expect(snapshot).toMatchObject({ lostAt: null, idle: [], stopped: { total: 3, interrupted: 1, idle: 1, settled: 1 } });
  });

  it('an idle name sent as a conversation is not resumed, so it never gets the message', async () => {
    const w = shutdownWorld();
    seedShutdownOffer(drained());
    expect(await startBackendRestartResumeAll({ conversations: ['idle'] })).toEqual({ started: false, reason: 'nothing-to-resume' });
    expect(w.resumed).toEqual([]);
  });

  it('offers idle conversations alone, and drops one that is settled or runs again', async () => {
    const w = world([row('idle', ended), row('other', ended)]);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('conversation', 'idle', { wasWorking: false }), stopped('conversation', 'other', { wasWorking: false })]);
    expect((await getBackendRestartRecoverySnapshot()).lostAt).toBe(new Date(NOW).toISOString());
    w.settled.add('idle');
    w.live?.add('conv-other');
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot).toMatchObject({ lostAt: null, idle: [] });
    expect(w.saved.at(-1)).toBeNull();
  });

  it('keeps the idle list and the counts across a dashboard restart', async () => {
    const w = shutdownWorld();
    seedShutdownOffer(drained());
    const saved = w.saved.at(-1)!;
    _resetBackendRestartRecoveryForTests();
    w.persisted = JSON.parse(JSON.stringify(saved)) as PersistedOffer;
    startBackendRestartRecovery(w.deps);
    await vi.advanceTimersByTimeAsync(0);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.idle?.map((c) => c.name)).toEqual(['idle']);
    expect(snapshot.stopped).toEqual({ total: 3, interrupted: 1, idle: 1, settled: 1 });
  });

  it('keeps the idle list across a terminal-backend restart', async () => {
    const w = shutdownWorld();
    seedShutdownOffer(drained());
    w.rows.set('new', row('new'));
    await restart(w);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.idle?.map((c) => c.name)).toEqual(['idle']);
    expect(snapshot.conversations.map((c) => c.name)).toContain('new');
  });

  it('a conversation an older offer called interrupted moves to the idle list when this shutdown found it idle', async () => {
    const w = shutdownWorld();
    seedShutdownOffer([stopped('conversation', 'idle')]);
    seedShutdownOffer(drained());
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['busy']);
    expect(snapshot.idle?.map((c) => c.name)).toEqual(['idle']);
    expect(w.resumed).toEqual([]);
  });
});

describe('subset Resume all, stop, details, not listed and pressure (PAN-5803)', () => {
  it('resumes only the selected conversation and keeps the other offered', async () => {
    const w = world([row('a'), row('b')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);

    expect(await startBackendRestartResumeAll({ conversations: ['b'] })).toEqual({ started: true, conversations: 1 });
    await vi.advanceTimersByTimeAsync(0);

    expect(w.resumed).toEqual(['b']);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a']);
    expect(snapshot.run?.conversations?.map((c) => c.name)).toEqual(['b']);
    expect(snapshot.run?.agents).toEqual([]);
  });

  it('a selection that names nothing still offered starts nothing', async () => {
    const w = world([row('a')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);

    expect(await startBackendRestartResumeAll({ conversations: ['zzz'] })).toEqual({ started: false, reason: 'nothing-to-resume' });
    expect(await startBackendRestartResumeAll({ agents: [] })).toEqual({ started: false, reason: 'nothing-to-resume' });
    expect((await getBackendRestartRecoverySnapshot()).run).toBeNull();
  });

  it('stop ends a run before its next item and keeps the unstarted items offered', async () => {
    const w = world([row('a'), row('b'), row('c')]);
    const resume = w.deps.resume;
    w.deps.resume = async (name, cause) => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      return resume(name, cause);
    };
    startBackendRestartRecovery(w.deps);
    await restart(w);

    expect(stopBackendRestartResumeAll()).toBe(false);
    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);
    expect((await getBackendRestartRecoverySnapshot()).run?.current).toBe('a');
    expect(stopBackendRestartResumeAll()).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(w.resumed).toEqual(['a']);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.run?.state).toBe('done');
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['b', 'c']);
    expect(snapshot.run?.conversations?.map((c) => c.name)).toEqual(['a', 'b', 'c']);
    expect(stopBackendRestartResumeAll()).toBe(false);
  });

  it('lists a conversation paused after the offer under notListed', async () => {
    const w = world([row('a'), row('b')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    expect(await offeredNames()).toEqual(['a', 'b']);

    w.paused.add('conv-a');
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['b']);
    expect(snapshot.notListed).toEqual([{ id: 'a', kind: 'conversation', label: 'Title a', reason: 'paused' }]);
  });

  it('merges the described details into offered conversations and agents', async () => {
    const w = world([row('a')]);
    w.agentStates = new Set(['agent-pan-1']);
    w.details.set('a', { session: 'conv-a', projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: 'opus', lastActivityAt: null });
    w.details.set('agent-pan-1', { session: 'agent-pan-1', projectKey: 'myn', projectName: 'MYN', role: 'work' } as BackendRestartItemDetails);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([
      { kind: 'conversation', id: 'conv-a', name: 'a', label: 'a', wasWorking: true },
      { kind: 'agent', id: 'agent-pan-1', issueId: 'PAN-1', label: 'PAN-1 work agent', wasWorking: true },
    ]);
    w.rows.set('a', row('a', { status: 'ended', endedAt: new Date(NOW).toISOString() }));
    await vi.advanceTimersByTimeAsync(0);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations).toEqual([{ name: 'a', title: 'Title a', session: 'conv-a', projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: 'opus', lastActivityAt: null }]);
    expect(snapshot.agents).toEqual([{ id: 'agent-pan-1', issueId: 'PAN-1', label: 'PAN-1 work agent', session: 'agent-pan-1', projectKey: 'myn', projectName: 'MYN', role: 'work' }]);
  });

  it('reports the injected pressure reading', async () => {
    const w = world([row('a')]);
    w.pressure = { band: 'soft', availableBytes: 6 * 1024 ** 3 };
    let failing = false;
    w.deps.pressureNow = async () => {
      if (failing) throw new Error('no /proc');
      return w.pressure;
    };
    startBackendRestartRecovery(w.deps);
    await restart(w);
    expect((await getBackendRestartRecoverySnapshot()).pressure).toEqual({ band: 'soft', availableBytes: 6 * 1024 ** 3 });
    failing = true;
    expect((await getBackendRestartRecoverySnapshot()).pressure).toBeNull();
  });
});

describe('the saved offer (PAN-5803)', () => {
  function persistedOffer(overrides: Partial<PersistedOffer> = {}): PersistedOffer {
    return {
      version: 1,
      cause: 'reboot',
      lostAtMs: NOW - 60_000,
      names: ['a'],
      agents: [{ id: 'agent-pan-1', issueId: 'PAN-1', label: 'PAN-1 work agent' }],
      settled: true,
      endedAtSeen: {},
      details: { a: { session: 'conv-a', projectKey: 'overdeck', projectName: 'Overdeck' } },
      notListed: [],
      ...overrides,
    };
  }

  it('serves a saved offer after a restart of the service', async () => {
    const w = world([row('a', { status: 'ended', endedAt: new Date(NOW - 30_000).toISOString() })]);
    w.agentStates = new Set(['agent-pan-1']);
    w.persisted = persistedOffer();
    _resetBackendRestartRecoveryForTests();
    startBackendRestartRecovery(w.deps);
    await vi.advanceTimersByTimeAsync(0);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.cause).toBe('reboot');
    expect(snapshot.lostAt).toBe(new Date(NOW - 60_000).toISOString());
    expect(snapshot.conversations).toEqual([{ name: 'a', title: 'Title a', session: 'conv-a', projectKey: 'overdeck', projectName: 'Overdeck' }]);
    expect(snapshot.agents.map((agent) => agent.id)).toEqual(['agent-pan-1']);
  });

  it('saves each change and deletes the saved offer on dismiss', async () => {
    const w = world([row('a')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    expect(w.saved.at(-1)?.names).toEqual(['a']);

    dismissBackendRestartRecovery();
    expect(w.saved.at(-1)).toBeNull();
  });

  it('prunes an offered item that became live from the saved offer', async () => {
    const w = world([row('a'), row('b')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    expect(await offeredNames()).toEqual(['a', 'b']);

    w.live?.add('conv-a');
    expect(await offeredNames()).toEqual(['b']);
    expect(w.saved.at(-1)?.names).toEqual(['b']);
  });

  it('a boot still loading when the service is reset never lands in the next run', async () => {
    let release: (offer: PersistedOffer) => void = () => undefined;
    const first = world([row('a', { status: 'ended', endedAt: new Date(NOW).toISOString() })]);
    first.deps.loadOffer = () => new Promise<PersistedOffer>((resolve) => { release = resolve; });
    startBackendRestartRecovery(first.deps);

    _resetBackendRestartRecoveryForTests();
    const second = world([row('a', { status: 'ended', endedAt: new Date(NOW).toISOString() })]);
    startBackendRestartRecovery(second.deps);
    release(persistedOffer({ agents: [] }));
    await vi.advanceTimersByTimeAsync(0);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations).toEqual([]);
    expect(snapshot.lostAt).toBeNull();
  });
});

describe('the unclean-restart offer (PAN-5803)', () => {
  const ENDED = NOW - 5 * 60_000;
  const unclean: PreviousRunVerdict = { unclean: true, reason: 'host-rebooted', endedAtMs: ENDED, windowEndMs: ENDED + 90_000 };

  function candidates(names: string[], agentIds: string[] = []): RestartCandidates {
    return {
      conversations: names.map((name) => ({ name, title: `Title ${name}`, session: `conv-${name}`, projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: 'opus', lastActivityAt: new Date(ENDED - 60_000).toISOString() })),
      agents: agentIds.map((id) => ({ id, issueId: id.replace('agent-', '').toUpperCase(), label: `${id} work agent`, role: 'work', session: id, projectKey: 'overdeck', projectName: 'Overdeck' })),
      notListed: [{ id: 'paused-one', kind: 'conversation', label: 'Paused one', reason: 'paused' }],
    };
  }

  async function boot(w: World): Promise<void> {
    startBackendRestartRecovery(w.deps);
    await vi.advanceTimersByTimeAsync(0);
  }

  it('offers the candidates with cause reboot and the run end as the loss time', async () => {
    const w = world([row('a'), row('b')]);
    w.agentStates = new Set(['agent-pan-1']);
    w.verdict = unclean;
    w.candidates = candidates(['a', 'b'], ['agent-pan-1']);
    await boot(w);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.cause).toBe('reboot');
    expect(snapshot.lostAt).toBe(new Date(ENDED).toISOString());
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a', 'b']);
    expect(snapshot.conversations[0]).toMatchObject({ projectKey: 'overdeck', harness: 'claude-code', session: 'conv-a' });
    expect(snapshot.agents).toEqual([expect.objectContaining({ id: 'agent-pan-1', role: 'work', projectName: 'Overdeck' })]);
    expect(snapshot.notListed).toEqual([{ id: 'paused-one', kind: 'conversation', label: 'Paused one', reason: 'paused' }]);
    expect(w.saved.at(-1)?.cause).toBe('reboot');
  });

  it('leaves out a candidate whose session is live after the boot', async () => {
    const w = world([row('a'), row('b')]);
    w.agentStates = new Set(['agent-pan-1']);
    w.live = new Set(['conv-a']);
    w.liveAgents = new Set(['agent-pan-1']);
    w.verdict = unclean;
    w.candidates = candidates(['a', 'b'], ['agent-pan-1']);
    await boot(w);
    let snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['b']);
    expect(snapshot.agents).toEqual([]);

    // The Flywheel watchdog (or the operator) resumes one later: it drops out.
    w.live.add('conv-b');
    snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations).toEqual([]);
    expect(snapshot.lostAt).toBeNull();
  });

  it('offers nothing after a clean exit', async () => {
    const w = world([row('a')]);
    w.verdict = { unclean: false, reason: 'clean-exit' };
    w.candidates = candidates(['a']);
    await boot(w);
    expect((await getBackendRestartRecoverySnapshot()).conversations).toEqual([]);
    expect(w.runMarkerCalls).toBe(1);
  });

  it('offers nothing when a shutdown record is present at start, even after an unclean run', async () => {
    const w = world([row('a')]);
    w.shutdownRecord = true;
    w.verdict = unclean;
    w.candidates = candidates(['a']);
    await boot(w);
    expect((await getBackendRestartRecoverySnapshot()).conversations).toEqual([]);
  });

  it('a shutdown offer seeded first keeps its cause and takes the reboot items in', async () => {
    const w = world([row('s', { status: 'ended', endedAt: new Date(NOW).toISOString() }), row('a')]);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([{ kind: 'conversation', id: 'conv-s', name: 's', label: 's', wasWorking: true }]);
    seedRebootOffer(ENDED, candidates(['a']));

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.cause).toBe('shutdown');
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['s', 'a']);
  });

  it('a second unclean boot that finds nothing new keeps the saved incident', async () => {
    const T1 = NOW - 3 * 60 * 60_000;
    const w = world([row('a'), row('b')]);
    w.live = new Set(['conv-b']);
    w.persisted = {
      version: 1,
      cause: 'reboot',
      lostAtMs: T1,
      names: ['a'],
      agents: [],
      settled: true,
      endedAtSeen: {},
      details: {},
      notListed: [],
    };
    w.verdict = unclean;
    // 'a' is already offered and 'b' is live now.
    w.candidates = candidates(['a', 'b']);
    await boot(w);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.lostAt).toBe(new Date(T1).toISOString());
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a']);
  });

  it('still writes the run marker when loading the saved offer fails', async () => {
    const w = world([row('a')]);
    w.deps.loadOffer = async () => { throw new Error('EACCES'); };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    w.verdict = unclean;
    w.candidates = candidates(['a']);
    await boot(w);
    expect(w.runMarkerCalls).toBe(1);
    expect((await getBackendRestartRecoverySnapshot()).cause).toBe('reboot');
  });

  it('shows nothing while the backend does not answer, then offers what is not live (PAN-7052)', async () => {
    const w = world([row('a'), row('b')]);
    w.live = null;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    w.verdict = unclean;
    w.candidates = candidates(['a', 'b']);
    await boot(w);
    let snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations).toEqual([]);
    expect(snapshot.lostAt).toBeNull();

    w.live = new Set(['conv-b']);
    snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.cause).toBe('reboot');
    expect(snapshot.lostAt).toBe(new Date(ENDED).toISOString());
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a']);
  });

  it('keeps agents hidden until the agent inventory answers, then offers the ones not running (PAN-7052)', async () => {
    const w = world([row('a')]);
    w.agentStates = new Set(['agent-pan-1', 'agent-pan-2']);
    w.liveAgents = null;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    w.verdict = unclean;
    w.candidates = candidates(['a'], ['agent-pan-1', 'agent-pan-2']);
    await boot(w);
    let snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a']);
    expect(snapshot.agents).toEqual([]);

    // Still hidden after a dashboard restart, although the conversations are settled by now.
    const saved = w.saved.at(-1);
    expect(saved).toMatchObject({ settled: true, agentsUnverified: true });
    _resetBackendRestartRecoveryForTests();
    const next = world([row('a')]);
    next.agentStates = w.agentStates;
    next.liveAgents = null;
    next.persisted = saved ?? null;
    next.verdict = { unclean: false, reason: 'clean-exit' };
    await boot(next);
    expect((await getBackendRestartRecoverySnapshot()).agents).toEqual([]);

    next.liveAgents = new Set(['agent-pan-1']);
    snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.agents.map((agent) => agent.id)).toEqual(['agent-pan-2']);
    expect(next.saved.at(-1)).not.toHaveProperty('agentsUnverified');
  });

  it('keeps the offer when the dashboard restarts before the backend answers (PAN-7052)', async () => {
    const w = world([row('a')]);
    w.live = null;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    w.verdict = unclean;
    w.candidates = candidates(['a']);
    await boot(w);
    const saved = w.saved.at(-1);
    expect(saved).toMatchObject({ cause: 'reboot', names: ['a'], settled: false });

    // `pan restart` ends the first run cleanly; the next one loads the file.
    _resetBackendRestartRecoveryForTests();
    const next = world([row('a', { status: 'ended', endedAt: new Date(ENDED).toISOString() })]);
    next.persisted = saved ?? null;
    next.verdict = { unclean: false, reason: 'clean-exit' };
    await boot(next);

    expect((await getBackendRestartRecoverySnapshot()).conversations.map((c) => c.name)).toEqual(['a']);
  });

  it('keeps the reboot cause after the run empties the offer', async () => {
    const w = world([row('a')]);
    w.verdict = unclean;
    w.candidates = candidates(['a']);
    await boot(w);
    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);
    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations).toEqual([]);
    expect(snapshot.run?.state).toBe('done');
    expect(snapshot.cause).toBe('reboot');
  });

  it('resumes reboot conversations with cause system', async () => {
    const w = world([row('a')]);
    w.verdict = unclean;
    w.candidates = candidates(['a']);
    await boot(w);
    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.causes).toEqual(['system']);
  });
});

describe('work agents after a terminal-backend restart (PAN-5803)', () => {
  function agentCandidates(ids: string[]): RestartCandidates {
    return {
      conversations: [],
      agents: ids.map((id) => ({ id, issueId: id.replace('agent-', '').toUpperCase(), label: `${id} work agent`, role: 'work', session: id, projectKey: 'overdeck', projectName: 'Overdeck' })),
      notListed: [],
    };
  }

  it('offers a work agent from an agent-only loss whose scan ends after the restore', async () => {
    const w = world([]);
    w.agentStates = new Set(['agent-pan-7']);
    let finishScan: (found: RestartCandidates) => void = () => undefined;
    const kinds: Array<ReadonlyArray<string>> = [];
    w.deps.selectCandidates = (input) => {
      kinds.push(input.kinds);
      return new Promise<RestartCandidates>((resolve) => { finishScan = resolve; });
    };
    startBackendRestartRecovery(w.deps);
    await vi.advanceTimersByTimeAsync(0);
    w.liveAgents = new Set();
    await restart(w);
    expect((await getBackendRestartRecoverySnapshot()).lostAt).toBeNull();

    finishScan(agentCandidates(['agent-pan-7']));
    await vi.advanceTimersByTimeAsync(0);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(kinds).toEqual([['agent']]);
    expect(snapshot.cause).toBe('backend-restart');
    expect(snapshot.lostAt).toBe(new Date(NOW).toISOString());
    expect(snapshot.agents).toEqual([expect.objectContaining({ id: 'agent-pan-7', role: 'work', projectKey: 'overdeck' })]);
  });

  it('offers an agent with recent activity and no live pane, but not a live one', async () => {
    const w = world([row('a')]);
    w.agentStates = new Set(['agent-pan-7', 'agent-pan-8']);
    w.candidates = agentCandidates(['agent-pan-7', 'agent-pan-8']);
    startBackendRestartRecovery(w.deps);
    w.liveAgents = new Set(['agent-pan-8']);
    await restart(w);

    const snapshot = await getBackendRestartRecoverySnapshot();
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a']);
    expect(snapshot.agents.map((agent) => agent.id)).toEqual(['agent-pan-7']);
  });

  it('a loss with nothing to offer and no agents ends with no incident', async () => {
    const w = world([]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    expect(await getBackendRestartRecoverySnapshot()).toMatchObject({ lostAt: null, conversations: [], agents: [] });
    expect(w.saved.at(-1)).toBeNull();
  });

  it('resumes backend-restart and reboot agents with cause system, shutdown agents with operator', async () => {
    const w = world([]);
    w.agentStates = new Set(['agent-pan-7', 'agent-pan-9']);
    w.candidates = agentCandidates(['agent-pan-7']);
    startBackendRestartRecovery(w.deps);
    w.liveAgents = new Set();
    await restart(w);
    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);

    seedShutdownOffer([{ kind: 'agent', id: 'agent-pan-9', issueId: 'PAN-9', label: 'PAN-9', wasWorking: true }]);
    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);

    // The resumed shutdown agent is live: reading the offer prunes it, so the reboot offer starts fresh.
    expect((await getBackendRestartRecoverySnapshot()).agents).toEqual([]);
    seedRebootOffer(NOW, { conversations: [], agents: agentCandidates(['agent-pan-7']).agents, notListed: [] });
    w.liveAgents.delete('agent-pan-7');
    expect((await getBackendRestartRecoverySnapshot()).cause).toBe('reboot');
    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);

    expect(w.resumedAgents.map((r) => [r.id, r.resumeCause])).toEqual([
      ['agent-pan-7', 'system'],
      ['agent-pan-9', 'operator'],
      ['agent-pan-7', 'system'],
    ]);
  });
});

describe('an answer counts everywhere (PAN-7512)', () => {
  const endedAt = new Date(NOW - 1_000).toISOString();
  const ended = (name: string) => row(name, { status: 'ended', endedAt });
  const snapshotNow = () => getBackendRestartRecoverySnapshot();
  const answeredNow = async () => (await snapshotNow()).answered;

  /** Two interrupted conversations and one agent that a shutdown stopped. */
  function shutdownOffer(): World {
    const w = world([ended('a'), ended('b')]);
    w.agentStates = new Set(['agent-pan-1', 'agent-pan-2']);
    startBackendRestartRecovery(w.deps);
    seedShutdownOffer([stopped('conversation', 'a'), stopped('conversation', 'b'), stopped('agent', 'agent-pan-1')]);
    return w;
  }

  async function restartService(w: World, saved: PersistedOffer): Promise<void> {
    _resetBackendRestartRecoveryForTests();
    w.persisted = JSON.parse(JSON.stringify(saved)) as PersistedOffer;
    startBackendRestartRecovery(w.deps);
    await vi.advanceTimersByTimeAsync(0);
  }

  it('Later answers and keeps the offer', async () => {
    shutdownOffer();
    expect(await snapshotNow()).not.toHaveProperty('answered');
    expect(answerBackendRestartRecovery({ conversations: ['a', 'b'] })).toBe(true);
    // The agent is not answered for yet.
    expect(await snapshotNow()).not.toHaveProperty('answered');
    expect(answerBackendRestartRecovery({ agents: ['agent-pan-1'] })).toBe(true);
    const snapshot = await snapshotNow();
    expect(snapshot.answered).toBe(true);
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a', 'b']);
    expect(snapshot.agents.map((agent) => agent.id)).toEqual(['agent-pan-1']);
  });

  it('answers for every interrupted session without a selection, and for nothing without an offer', async () => {
    const w = world([]);
    startBackendRestartRecovery(w.deps);
    expect(answerBackendRestartRecovery()).toBe(false);
    w.agentStates = new Set(['agent-pan-1']);
    seedShutdownOffer([stopped('agent', 'agent-pan-1')]);
    expect(answerBackendRestartRecovery()).toBe(true);
    expect(await answeredNow()).toBe(true);
  });

  it('keeps the answer in the saved offer across a restart of the service', async () => {
    const w = shutdownOffer();
    answerBackendRestartRecovery();
    const saved = w.saved.at(-1)!;
    expect(saved.answered).toEqual(['a', 'b', 'agent-pan-1']);
    await restartService(w, saved);
    expect(await answeredNow()).toBe(true);
  });

  it('loads a saved file without the field as not answered', async () => {
    const w = shutdownOffer();
    const saved = w.saved.at(-1)!;
    expect(saved).not.toHaveProperty('answered');
    await restartService(w, saved);
    expect(await offeredNames()).toEqual(['a', 'b']);
    expect(await snapshotNow()).not.toHaveProperty('answered');
  });

  it('a started run answers for the unselected items too', async () => {
    const w = shutdownOffer();
    expect(await startBackendRestartResumeAll({ conversations: ['a'] })).toEqual({ started: true, conversations: 1 });
    await vi.advanceTimersByTimeAsync(0);
    const snapshot = await snapshotNow();
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['b']);
    expect(snapshot.answered).toBe(true);
    expect(w.saved.at(-1)?.answered).toEqual(['b', 'agent-pan-1']);
  });

  it('a refused start answers nothing', async () => {
    shutdownOffer();
    expect(await startBackendRestartResumeAll({ conversations: ['zzz'] })).toEqual({ started: false, reason: 'nothing-to-resume' });
    expect(await snapshotNow()).not.toHaveProperty('answered');
  });

  it('keeps carried sessions answered through a backend restart', async () => {
    const w = shutdownOffer();
    answerBackendRestartRecovery();
    vi.setSystemTime(NOW + 60 * 60_000);
    await restart(w);
    const snapshot = await snapshotNow();
    expect(snapshot.lostAt).toBe(new Date(NOW + 60 * 60_000).toISOString());
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a', 'b']);
    expect(snapshot.answered).toBe(true);
  });

  it('asks again about a conversation that stopped again', async () => {
    const w = shutdownOffer();
    answerBackendRestartRecovery();
    vi.setSystemTime(NOW + 60 * 60_000);
    // Resumed by hand, then lost with the backend.
    w.rows.set('a', row('a'));
    await restart(w);
    expect(await snapshotNow()).not.toHaveProperty('answered');
  });

  it('asks again about an agent that worked again before the loss', async () => {
    const w = shutdownOffer();
    answerBackendRestartRecovery();
    vi.setSystemTime(NOW + 60 * 60_000);
    w.candidates = { conversations: [], agents: [{ id: 'agent-pan-1', issueId: 'PAN-1', label: 'PAN-1 work agent' }], notListed: [] };
    await restart(w);
    expect(await snapshotNow()).not.toHaveProperty('answered');
  });

  it('asks about a further session a second shutdown stopped, and about the same one again', async () => {
    const w = shutdownOffer();
    answerBackendRestartRecovery();
    seedShutdownOffer([stopped('agent', 'agent-pan-2')]);
    expect(await snapshotNow()).not.toHaveProperty('answered');
    answerBackendRestartRecovery();
    seedShutdownOffer([]);
    expect(await answeredNow()).toBe(true);
    seedShutdownOffer([stopped('agent', 'agent-pan-1')]);
    expect(await snapshotNow()).not.toHaveProperty('answered');
  });

  it.each(['shutdown', 'reboot'] as const)('asks about reboot items that join a %s offer', async (cause) => {
    const w = world([ended('a'), row('new')]);
    startBackendRestartRecovery(w.deps);
    const found = (name: string): RestartCandidates => ({ conversations: [{ name, title: null, session: `conv-${name}` }], agents: [], notListed: [] });
    if (cause === 'shutdown') seedShutdownOffer([stopped('conversation', 'a')]);
    else seedRebootOffer(NOW - 60_000, found('a'));
    await vi.advanceTimersByTimeAsync(0);
    answerBackendRestartRecovery();
    // The boot found nothing running: the answer stands.
    seedRebootOffer(NOW, { conversations: [], agents: [], notListed: [] });
    expect(await answeredNow()).toBe(true);
    seedRebootOffer(NOW, found('new'));
    const snapshot = await snapshotNow();
    expect(snapshot.cause).toBe(cause);
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['a', 'new']);
    expect(snapshot).not.toHaveProperty('answered');
  });

  it.each(['conversation', 'agent'] as const)('asks again about an answered %s that an unclean restart stopped again, though nobody read the offer since', async (kind) => {
    const w = shutdownOffer();
    answerBackendRestartRecovery();
    const saved = w.saved.at(-1)!;
    // It ran again with no page open, and the host went down: the saved offer still holds it, answered.
    w.verdict = { unclean: true, reason: 'host-rebooted', endedAtMs: NOW + 60 * 60_000, windowEndMs: NOW + 60 * 60_000 + 90_000 };
    w.candidates = kind === 'conversation'
      ? { conversations: [{ name: 'a', title: null, session: 'conv-a' }], agents: [], notListed: [] }
      : { conversations: [], agents: [{ id: 'agent-pan-1', issueId: 'PAN-1', label: 'PAN-1 work agent' }], notListed: [] };
    await restartService(w, saved);
    const snapshot = await snapshotNow();
    expect(snapshot.lostAt).toBe(new Date(NOW).toISOString());
    expect(snapshot).not.toHaveProperty('answered');
    expect(w.saved.at(-1)?.answered).toEqual(['a', 'b', 'agent-pan-1'].filter((id) => id !== (kind === 'conversation' ? 'a' : 'agent-pan-1')));
  });

  it('keeps the answer for an agent that a second backend loss only finds again', async () => {
    const w = world([]);
    w.agentStates = new Set(['agent-pan-1']);
    startBackendRestartRecovery(w.deps);
    const agent = { id: 'agent-pan-1', issueId: 'PAN-1', label: 'PAN-1 work agent', lastActivityAt: new Date(NOW - 60_000).toISOString() };
    w.candidates = { conversations: [], agents: [agent], notListed: [] };
    await restart(w);
    answerBackendRestartRecovery();
    // Five minutes later: the scan's window still holds the write from before the first loss.
    vi.setSystemTime(NOW + 5 * 60_000);
    await restart(w);
    expect(await answeredNow()).toBe(true);
    // It wrote again since the second loss, so the third one stopped it anew.
    vi.setSystemTime(NOW + 10 * 60_000);
    w.candidates = { conversations: [], agents: [{ ...agent, lastActivityAt: new Date(NOW + 9 * 60_000).toISOString() }], notListed: [] };
    await restart(w);
    expect(await snapshotNow()).not.toHaveProperty('answered');
  });

  it('a saved answer does not count for a session the loading boot already recorded', async () => {
    // `b` ended before the loss window, so the loss does not record it.
    const w = world([row('a'), row('b', { status: 'ended', endedAt: new Date(NOW - 2 * RESTART_EXIT_WINDOW_MS).toISOString() })]);
    let release: (offer: PersistedOffer) => void = () => undefined;
    w.deps.loadOffer = () => new Promise<PersistedOffer>((resolve) => { release = resolve; });
    startBackendRestartRecovery(w.deps);
    noteBackendLost();
    release({ version: 1, cause: 'backend-restart', lostAtMs: NOW - 60_000, names: ['a', 'b'], agents: [], answered: ['a', 'b'], settled: true, endedAtSeen: {}, details: {}, notListed: [] });
    await vi.advanceTimersByTimeAsync(0);
    noteBackendRestored();
    await vi.advanceTimersByTimeAsync(0);
    expect(await offeredNames()).toEqual(['a', 'b']);
    expect(w.saved.at(-1)?.answered).toEqual(['b']);
  });

  it('drops a settled interrupted conversation with its reason, and keeps one only the idle sweep settled', async () => {
    const w = shutdownOffer();
    w.settled.add('a');
    w.idleSettled.add('b');
    const snapshot = await snapshotNow();
    expect(snapshot.conversations.map((c) => c.name)).toEqual(['b']);
    expect(snapshot.notListed).toEqual([{ id: 'a', kind: 'conversation', label: 'Title a', reason: 'settled' }]);
  });

  it('drops a settled interrupted conversation from a backend-restart offer too', async () => {
    const w = world([row('a'), row('b')]);
    startBackendRestartRecovery(w.deps);
    await restart(w);
    w.settled.add('a');
    expect(await offeredNames()).toEqual(['b']);
  });
});

describe('PAN-5836 admit-all switch', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('restartRecoveryEnvOverrides returns nothing without the switch', () => {
    expect(restartRecoveryEnvOverrides({ OVERDECK_DISABLE_DEACON: '1' })).toEqual({});
  });

  it('a primary dashboard ignores the switch and warns', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(restartRecoveryEnvOverrides({ [ADMIT_ALL_ENV]: '1' })).toEqual({});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not a peer dashboard'));
  });

  it('a peer dashboard admits every step', async () => {
    const overrides = restartRecoveryEnvOverrides({ OVERDECK_DISABLE_DEACON: '1', [ADMIT_ALL_ENV]: '1' });
    await expect(overrides.pressureBand?.()).resolves.toBe('ok');
  });

  it('with the switch, Resume all resumes without waiting on a holding governor', async () => {
    vi.stubEnv('OVERDECK_DISABLE_DEACON', '1');
    vi.stubEnv(ADMIT_ALL_ENV, '1');
    const w = world([row('a'), row('b')]);
    w.bands = ['hard', 'hard', 'hard', 'hard'];
    const { pressureBand: _unused, ...rest } = w.deps;
    startBackendRestartRecovery(rest);
    await restart(w);

    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);

    expect(w.resumed).toEqual(['a', 'b']);
    expect((await getBackendRestartRecoverySnapshot()).run).toMatchObject({ state: 'done', waitingForPressure: false });
  });

  it('without the switch, the default governor still holds Resume all', async () => {
    vi.stubEnv('OVERDECK_DISABLE_DEACON', '1');
    const w = world([row('a'), row('b')]);
    const { pressureBand: _unused, ...rest } = w.deps;
    startBackendRestartRecovery(rest);
    await restart(w);

    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);

    expect(w.resumed).toEqual([]);
    expect((await getBackendRestartRecoverySnapshot()).run).toMatchObject({ waitingForPressure: true });
  });

  it('an explicit pressureBand override still wins over the switch', async () => {
    vi.stubEnv('OVERDECK_DISABLE_DEACON', '1');
    vi.stubEnv(ADMIT_ALL_ENV, '1');
    const w = world([row('a'), row('b')]);
    w.bands = ['hard', 'ok', 'ok'];
    startBackendRestartRecovery(w.deps);
    await restart(w);

    await startBackendRestartResumeAll();
    await vi.advanceTimersByTimeAsync(0);

    expect(w.resumed).toEqual([]);
    expect((await getBackendRestartRecoverySnapshot()).run).toMatchObject({ waitingForPressure: true });
  });
});
