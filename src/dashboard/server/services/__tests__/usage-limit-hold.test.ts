/**
 * PAN-5856: the usage-limit hold service. The scan that finds Claude Code
 * sessions stopped at the usage-limit menu, the reset instant it records
 * (transcript first, else the menu text anchored at first sight), the resume
 * mode, and the primary-dashboard-only start.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyHoldMemory } from '../usage-limit-hold-store.js';

import type { MemoryPressureBand } from '../../../../lib/cloister/memory-governor.js';
import type { ScheduledMessageStatus } from '../../../../lib/overdeck/conversation-scheduled-messages.js';
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import { paneChoiceFromText } from '../../../../lib/session-pane-choice.js';
import type { TerminalBackend } from '../../../../lib/terminal-backends/types.js';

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

const herdr = vi.hoisted(() => ({ findHerdrAgentPane: vi.fn(async () => null) }));
vi.mock('../../../../lib/terminal-backends/herdr.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/terminal-backends/herdr.js')>()),
  findHerdrAgentPane: herdr.findHerdrAgentPane,
}));
const tmux = vi.hoisted(() => ({ capturePane: vi.fn(async (_session: string, _lines?: number) => '') }));
vi.mock('../../../../lib/tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tmux.js')>()),
  capturePane: tmux.capturePane,
}));

const messaging = vi.hoisted(() => ({ messageAgent: vi.fn() }));
vi.mock('../../../../lib/agents/messaging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/messaging.js')>()),
  messageAgent: messaging.messageAgent,
}));
const conversationDoor = vi.hoisted(() => ({ handleConversationMessage: vi.fn() }));
vi.mock('../../../../lib/overdeck/conversation-message.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-message.js')>()),
  handleConversationMessage: conversationDoor.handleConversationMessage,
}));

const { USAGE_LIMIT_RESUME_MESSAGE } = await import('../../../../lib/usage-limit-hold.js');
const { jsonResponse } = await import('../../http-helpers.js');
const { readGovernorReserves, resetGovernorModeForTests } = await import('../../../../lib/cloister/memory-governor.js');
const {
  DIALOG_CLOSE_WAIT_MS,
  MESSAGE_RETRY_MS,
  PRESSURE_WAIT_MS,
  _usageLimitResumeRunDoneForTests,
  startDueAutoResumes,
  startUsageLimitResumeAll,
  stopUsageLimitResumeAll,
  USAGE_LIMIT_HOLD_TICK_MS,
  _resetUsageLimitHoldForTests,
  getUsageLimitHoldSnapshot,
  readHoldPane,
  scanUsageLimitHolds,
  startUsageLimitHold,
} = await import('../usage-limit-hold.js');
type UsageLimitHoldDeps = import('../usage-limit-hold.js').UsageLimitHoldDeps;
type LiveHoldAgent = import('../usage-limit-hold.js').LiveHoldAgent;
type TranscriptLimit = import('../usage-limit-hold.js').TranscriptLimit;
type DeliveryResult = import('../usage-limit-hold.js').DeliveryResult;

/** The menu exactly as the issue quotes it. */
const MENU = [
  "You've hit your weekly limit · resets Dec 6, 8pm (America/New_York)",
  'What do you want to do?',
  '❯ 1. Stop and wait for limit to reset',
  '  2. Wait here, then continue automatically at Dec 6, 8pm',
  '  3. Switch to usage credits',
  'Enter to confirm · Esc to cancel',
].join('\n');

const SESSION_MENU = MENU.replace('weekly limit · resets Dec 6, 8pm', 'session limit · resets 9am');

const RESUME_GATE = [
  'This session is 4h 5m old and 146.9k tokens.',
  '',
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  '',
  'Enter to confirm · Esc to cancel',
].join('\n');

const PROMPT = '❯ ';

/** 2026-12-02T21:00Z; the issue's reset (Dec 6, 8pm New York) is 2026-12-07T01:00Z. */
const NOW = Date.parse('2026-12-02T21:00:00.000Z');
const RESET_ISO = '2026-12-07T01:00:00.000Z';

function conversation(name: string, overrides: Partial<LegacyConversation> = {}): LegacyConversation {
  return {
    name,
    tmuxSession: name === 'flywheel' ? 'conv-flywheel' : `conv-${name}`,
    title: null,
    issueId: null,
    laneKey: null,
    ...overrides,
  } as LegacyConversation;
}

interface World {
  /** A fixed clock; null follows the fake system time. */
  nowMs: number | null;
  agents: LiveHoldAgent[];
  conversations: LegacyConversation[];
  screens: Map<string, string | Error>;
  agentTranscripts: Map<string, TranscriptLimit>;
  listError: Error | null;
  reads: string[];
  band: MemoryPressureBand;
  paused: Set<string>;
  answers: Array<{ session: string; selectedIndex: number; signature: string }>;
  /** The label of every option any answerChoice call selected. */
  answeredLabels: string[];
  answer: (session: string) => Promise<{ ok: boolean; error?: string }>;
  deliveries: Array<{ target: string; text: string }>;
  deliver: (target: string) => Promise<DeliveryResult>;
  /** Use the production deliverToAgent (through the mocked messageAgent). */
  realAgentDelivery: boolean;
  /** Use the production deliverToConversation (through the mocked door). */
  realConversationDelivery: boolean;
  scheduledHeads: Map<string, ScheduledMessageStatus>;
  scheduledSends: string[];
  frozen: boolean;
}

let world: World;

function deps(): Partial<UsageLimitHoldDeps> {
  return {
    now: () => world.nowMs ?? Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    listLiveAgents: async () => {
      if (world.listError) throw world.listError;
      return world.agents;
    },
    listLiveConversations: async () => world.conversations,
    readPane: async (session) => {
      world.reads.push(session);
      const screen = world.screens.get(session) ?? PROMPT;
      if (screen instanceof Error) throw screen;
      return screen;
    },
    readAgentTranscriptLimit: async (agentId) => world.agentTranscripts.get(agentId) ?? null,
    readConversationTranscriptLimit: async () => null,
    // PAN-6057: the PAN-5856 cases keep conversations operator-resumed and never touch ~/.overdeck.
    autoContinueConversations: () => false,
    notifyNewHold: async () => {},
    snoozeLimited: () => false,
    loadMemory: async () => emptyHoldMemory(),
    saveMemory: async () => {},
    isFrozen: () => world.frozen,
    pressureBand: async () => world.band,
    issuePaused: (issueId) => world.paused.has(issueId),
    answerChoice: async (session, answer) => {
      world.answers.push({ session, ...answer });
      const screen = world.screens.get(session);
      const label = typeof screen === 'string' ? paneChoiceFromText(screen)?.options[answer.selectedIndex]?.label : undefined;
      if (label) world.answeredLabels.push(label);
      return world.answer(session);
    },
    scheduledHeadStatus: (name) => world.scheduledHeads.get(name) ?? null,
    sendScheduledNow: async (name) => {
      world.scheduledSends.push(name);
      return 'sent';
    },
    ...(world.realAgentDelivery
      ? {}
      : {
          deliverToAgent: async (agentId: string, text: string) => {
            world.deliveries.push({ target: agentId, text });
            return world.deliver(agentId);
          },
        }),
    ...(world.realConversationDelivery
      ? {}
      : {
          deliverToConversation: async (name: string, text: string) => {
            world.deliveries.push({ target: name, text });
            return world.deliver(name);
          },
        }),
  };
}

function entries() {
  return getUsageLimitHoldSnapshot().entries;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  world = {
    nowMs: NOW,
    agents: [],
    conversations: [],
    screens: new Map(),
    agentTranscripts: new Map(),
    listError: null,
    reads: [],
    band: 'ok',
    paused: new Set(),
    answers: [],
    answeredLabels: [],
    answer: async () => ({ ok: true }),
    deliveries: [],
    deliver: async () => ({ ok: true, knownNotDelivered: false }),
    realAgentDelivery: false,
    realConversationDelivery: false,
    scheduledHeads: new Map(),
    scheduledSends: [],
    frozen: false,
  };
  messaging.messageAgent.mockReset();
  conversationDoor.handleConversationMessage.mockReset();
  _resetUsageLimitHoldForTests(deps());
});

afterEach(() => {
  // FR-7 / D5: across every test, no answer ever selects the credits option.
  expect(world.answeredLabels.filter((label) => /credits/i.test(label))).toEqual([]);
  _resetUsageLimitHoldForTests();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('usage-limit hold scan', () => {
  it('holds an agent at the menu with the reset instant from its transcript', async () => {
    world.agents = [{ id: 'agent-pan-5836', issueId: 'PAN-5836', role: 'plan', workspace: '/w/pan-5836' }];
    world.screens.set('agent-pan-5836', MENU);
    // quotaLimits.resetsAt 1796605200 → 2026-12-07T01:00:00.000Z
    world.agentTranscripts.set('agent-pan-5836', {
      resetsAt: new Date(1796605200 * 1000).toISOString(),
      window: 'seven_day',
      source: 'quota-limits',
    });

    await scanUsageLimitHolds();

    expect(entries()).toEqual([
      {
        id: 'agent-pan-5836',
        kind: 'agent',
        session: 'agent-pan-5836',
        label: 'PAN-5836 plan',
        issueId: 'PAN-5836',
        role: 'plan',
        resumeMode: 'auto',
        window: 'weekly',
        headline: "You've hit your weekly limit · resets Dec 6, 8pm (America/New_York)",
        resetsAt: RESET_ISO,
        resetsAtText: 'Dec 6, 8pm (America/New_York)',
        resetSource: 'quota-limits',
        since: new Date(NOW).toISOString(),
        state: 'blocked',
        lastError: null,
      },
    ]);
  });

  it('parses the reset from the pane text anchored at first sight when the transcript has none', async () => {
    world.agents = [{ id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', workspace: null }];
    world.screens.set('agent-pan-1', MENU);

    await scanUsageLimitHolds();

    expect(entries()[0]).toMatchObject({ resetsAt: RESET_ISO, resetSource: 'pane-text', window: 'weekly' });
  });

  it('reads the window from the headline of a session-limit menu', async () => {
    world.agents = [{ id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', workspace: null }];
    world.screens.set('agent-pan-1', SESSION_MENU);

    await scanUsageLimitHolds();

    expect(entries()[0]).toMatchObject({ window: 'session', resetSource: 'pane-text' });
  });

  it('holds nothing for a session-resume menu', async () => {
    world.agents = [{ id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', workspace: null }];
    world.screens.set('agent-pan-1', RESUME_GATE);

    await scanUsageLimitHolds();

    expect(entries()).toEqual([]);
  });

  it('keeps an entry whose pane read throws, creates none from it, and still reads the other panes', async () => {
    world.agents = [
      { id: 'agent-a', issueId: 'PAN-1', role: 'work', workspace: null },
      { id: 'agent-b', issueId: 'PAN-2', role: 'work', workspace: null },
    ];
    world.screens.set('agent-a', MENU);
    await scanUsageLimitHolds();
    const before = entries();
    expect(before.map((entry) => entry.id)).toEqual(['agent-a']);

    world.screens.set('agent-a', new Error('pane gone'));
    world.screens.set('agent-b', new Error('pane gone'));
    world.agents.push({ id: 'agent-c', issueId: 'PAN-3', role: 'work', workspace: null });
    world.screens.set('agent-c', MENU);
    world.reads = [];
    vi.setSystemTime(NOW + 1000);
    world.nowMs = NOW + 1000;
    await scanUsageLimitHolds();

    expect(world.reads).toEqual(['agent-a', 'agent-b', 'agent-c']);
    expect(entries().map((entry) => entry.id)).toEqual(['agent-a', 'agent-c']);
    expect(entries()[0]).toEqual(before[0]);
  });

  it('skips the whole scan and keeps every entry when the live list throws', async () => {
    world.agents = [{ id: 'agent-a', issueId: 'PAN-1', role: 'work', workspace: null }];
    world.screens.set('agent-a', MENU);
    await scanUsageLimitHolds();

    world.listError = new Error('state dir unreadable');
    world.screens.set('agent-a', PROMPT);
    await scanUsageLimitHolds();

    expect(entries().map((entry) => entry.id)).toEqual(['agent-a']);
  });

  it('removes an entry when the menu goes, and when the session is no longer live', async () => {
    world.agents = [
      { id: 'agent-a', issueId: 'PAN-1', role: 'work', workspace: null },
      { id: 'agent-b', issueId: 'PAN-2', role: 'work', workspace: null },
    ];
    world.screens.set('agent-a', MENU);
    world.screens.set('agent-b', MENU);
    await scanUsageLimitHolds();
    expect(entries()).toHaveLength(2);

    world.screens.set('agent-a', PROMPT);
    world.agents = [world.agents[0]!];
    await scanUsageLimitHolds();

    expect(entries()).toEqual([]);
  });

  it('keeps since and resetsAt across scans after the clock passes the reset', async () => {
    world.agents = [{ id: 'agent-a', issueId: 'PAN-1', role: 'work', workspace: null }];
    world.screens.set('agent-a', MENU);
    await scanUsageLimitHolds();
    const first = entries()[0]!;

    world.nowMs = Date.parse('2026-12-08T12:00:00.000Z');
    vi.setSystemTime(world.nowMs);
    await scanUsageLimitHolds();

    expect(entries()[0]).toEqual(first);
    expect(first).toMatchObject({ since: new Date(NOW).toISOString(), resetsAt: RESET_ISO });
  });

  it('replaces an entry whose menu headline changed', async () => {
    world.agents = [{ id: 'agent-a', issueId: 'PAN-1', role: 'work', workspace: null }];
    world.screens.set('agent-a', MENU);
    await scanUsageLimitHolds();

    world.nowMs = NOW + 60_000;
    world.screens.set('agent-a', SESSION_MENU);
    await scanUsageLimitHolds();

    expect(entries()[0]).toMatchObject({ window: 'session', since: new Date(NOW + 60_000).toISOString() });
  });

  it('resumes the Flywheel and lanes automatically and leaves other conversations to the operator', async () => {
    world.conversations = [
      conversation('flywheel'),
      conversation('lane-a', { laneKey: 'lane-a' }),
      conversation('myn-coordinator', { title: 'MYN coordinator' }),
    ];
    for (const conv of world.conversations) world.screens.set(conv.tmuxSession, MENU);

    await scanUsageLimitHolds();

    const byId = new Map(entries().map((entry) => [entry.id, entry]));
    expect(byId.get('flywheel')).toMatchObject({ kind: 'conversation', session: 'conv-flywheel', resumeMode: 'auto' });
    expect(byId.get('lane-a')).toMatchObject({ resumeMode: 'auto' });
    expect(byId.get('myn-coordinator')).toMatchObject({
      session: 'conv-myn-coordinator',
      label: 'MYN coordinator',
      resumeMode: 'operator',
      role: null,
    });
  });

  it('reports automatic resume off when the env switch is set or the Deacon is frozen', () => {
    expect(getUsageLimitHoldSnapshot()).toEqual({ entries: [], run: null, autoResumeEnabled: true });

    vi.stubEnv('OVERDECK_DISABLE_USAGE_LIMIT_AUTO_RESUME', '1');
    expect(getUsageLimitHoldSnapshot().autoResumeEnabled).toBe(false);

    vi.unstubAllEnvs();
    world.frozen = true;
    expect(getUsageLimitHoldSnapshot().autoResumeEnabled).toBe(false);
  });
});

describe('readHoldPane', () => {
  it('reads a legacy tmux conversation that Herdr does not hold through the tmux fallback', async () => {
    tmux.capturePane.mockResolvedValueOnce(MENU);
    const herdrBackend = { name: 'herdr' } as TerminalBackend;

    const screen = await readHoldPane('conv-legacy', herdrBackend);

    expect(herdr.findHerdrAgentPane).toHaveBeenCalledWith('conv-legacy');
    expect(tmux.capturePane).toHaveBeenCalledWith('conv-legacy', 90);
    expect(screen).toBe(MENU);
  });

  it('holds a legacy tmux conversation on a Herdr host', async () => {
    tmux.capturePane.mockResolvedValue(MENU);
    const herdrBackend = { name: 'herdr' } as TerminalBackend;
    world.conversations = [conversation('legacy')];
    _resetUsageLimitHoldForTests({ ...deps(), readPane: (session) => readHoldPane(session, herdrBackend) });

    await scanUsageLimitHolds();

    expect(tmux.capturePane).toHaveBeenCalledWith('conv-legacy', 90);
    expect(entries()).toEqual([expect.objectContaining({ id: 'legacy', session: 'conv-legacy', state: 'blocked' })]);
    tmux.capturePane.mockReset();
  });
});

describe('startUsageLimitHold', () => {
  it('does not start in a peer dashboard', () => {
    vi.stubEnv('OVERDECK_DISABLE_DEACON', '1');
    expect(startUsageLimitHold(deps())).toBe(false);
  });

  it('scans at start and on every tick, and starts only once', async () => {
    world.agents = [{ id: 'agent-a', issueId: 'PAN-1', role: 'work', workspace: null }];
    world.screens.set('agent-a', MENU);

    expect(startUsageLimitHold(deps())).toBe(true);
    expect(startUsageLimitHold(deps())).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(entries().map((entry) => entry.id)).toEqual(['agent-a']);

    world.screens.set('agent-a', PROMPT);
    await vi.advanceTimersByTimeAsync(USAGE_LIMIT_HOLD_TICK_MS);
    expect(entries()).toEqual([]);
  });
});

const REORDERED_MENU = [
  "You've hit your weekly limit · resets Dec 6, 8pm (America/New_York)",
  'What do you want to do?',
  '❯ 1. Switch to usage credits',
  '  2. Wait here, then continue automatically at Dec 6, 8pm',
  '  3. Stop and wait for limit to reset',
  'Enter to confirm · Esc to cancel',
].join('\n');

const NO_STOP_MENU = [
  "You've hit your weekly limit · resets Dec 6, 8pm (America/New_York)",
  'What do you want to do?',
  '❯ 1. Wait here, then continue automatically at Dec 6, 8pm',
  '  2. Switch to usage credits',
  'Enter to confirm · Esc to cancel',
].join('\n');

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function holdAgents(...ids: string[]): void {
  for (const [index, id] of ids.entries()) {
    world.agents.push({ id, issueId: `PAN-${index + 1}`, role: 'work', workspace: null });
    world.screens.set(id, MENU);
  }
}

/** Run every pending timer and wait for the run to finish. */
async function finishRun(): Promise<void> {
  await vi.runAllTimersAsync();
  await _usageLimitResumeRunDoneForTests();
}

function entryOf(id: string) {
  return entries().find((entry) => entry.id === id);
}

describe('usage-limit resume run', () => {
  it('answers "Stop and wait for limit to reset" and sends the continue message', async () => {
    holdAgents('agent-a');
    await scanUsageLimitHolds();
    const signature = paneChoiceFromText(MENU)!.signature;

    expect(startUsageLimitResumeAll('operator')).toEqual({ started: true, count: 1 });
    await finishRun();

    expect(world.answers).toEqual([{ session: 'agent-a', selectedIndex: 0, signature }]);
    expect(world.answeredLabels).toEqual(['Stop and wait for limit to reset']);
    expect(world.deliveries).toEqual([{ target: 'agent-a', text: USAGE_LIMIT_RESUME_MESSAGE }]);
    expect(USAGE_LIMIT_RESUME_MESSAGE).toBe('The usage limit has reset; continue where you stopped.');
    expect(entries()).toEqual([]);
    expect(getUsageLimitHoldSnapshot().run).toMatchObject({
      trigger: 'operator',
      state: 'done',
      total: 1,
      results: [{ id: 'agent-a', outcome: 'resumed' }],
    });
  });

  it('answers the stop-and-wait option by label when the options are reordered', async () => {
    holdAgents('agent-a');
    world.screens.set('agent-a', REORDERED_MENU);
    await scanUsageLimitHolds();

    startUsageLimitResumeAll('operator');
    await finishRun();

    expect(world.answers.map((answer) => answer.selectedIndex)).toEqual([2]);
    expect(world.answeredLabels).toEqual(['Stop and wait for limit to reset']);
  });

  it('fails without answering a menu that has no stop-and-wait option', async () => {
    holdAgents('agent-a');
    world.screens.set('agent-a', NO_STOP_MENU);
    await scanUsageLimitHolds();

    startUsageLimitResumeAll('operator');
    await finishRun();

    expect(world.answers).toEqual([]);
    expect(world.deliveries).toEqual([]);
    expect(getUsageLimitHoldSnapshot().run?.results).toEqual([
      { id: 'agent-a', outcome: 'failed', reason: 'no "Stop and wait for limit to reset" option' },
    ]);
    expect(entryOf('agent-a')).toMatchObject({ state: 'blocked', lastError: 'no "Stop and wait for limit to reset" option' });
  });

  it('resumes an operator conversation on Resume all', async () => {
    world.conversations = [conversation('myn-coordinator')];
    world.screens.set('conv-myn-coordinator', MENU);
    await scanUsageLimitHolds();
    expect(entryOf('myn-coordinator')?.resumeMode).toBe('operator');

    startUsageLimitResumeAll('operator');
    await finishRun();

    expect(world.answers.map((answer) => answer.session)).toEqual(['conv-myn-coordinator']);
    expect(world.deliveries).toEqual([{ target: 'myn-coordinator', text: USAGE_LIMIT_RESUME_MESSAGE }]);
  });

  it('waits under memory pressure and resumes once the band is ok', async () => {
    holdAgents('agent-a');
    await scanUsageLimitHolds();
    world.band = 'soft';

    startUsageLimitResumeAll('operator');
    await vi.advanceTimersByTimeAsync(0);
    expect(getUsageLimitHoldSnapshot().run).toMatchObject({ state: 'running', waitingForPressure: true });
    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS * 3);
    expect(world.answers).toEqual([]);

    world.band = 'ok';
    await finishRun();
    expect(world.answers).toHaveLength(1);
    expect(getUsageLimitHoldSnapshot().run?.waitingForPressure).toBe(false);
  });

  it('waits with little memory on Windows and resumes with enough, through the real governor (PAN-8335)', async () => {
    const { pressureBand: _stub, ...withRealGovernor } = deps();
    _resetUsageLimitHoldForTests(withRealGovernor);
    const { hardBytes, recoveryBytes } = readGovernorReserves();
    const enough = recoveryBytes + 1024 ** 3;
    resetGovernorModeForTests();
    windows.reading = { totalBytes: 2 * enough, freeBytes: hardBytes / 2 };
    try {
      holdAgents('agent-a');
      await scanUsageLimitHolds();

      startUsageLimitResumeAll('operator');
      await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS * 3);
      expect(getUsageLimitHoldSnapshot().run).toMatchObject({ state: 'running', waitingForPressure: true });
      expect(world.answers).toEqual([]);

      windows.reading = { totalBytes: 2 * enough, freeBytes: enough };
      await finishRun();
      expect(world.answers).toHaveLength(1);
    } finally {
      windows.reading = null;
      resetGovernorModeForTests();
    }
  });

  it('ends a run on Stop while the pressure wait stays soft', async () => {
    holdAgents('agent-a');
    await scanUsageLimitHolds();
    world.band = 'soft';

    startUsageLimitResumeAll('operator');
    await vi.advanceTimersByTimeAsync(0);
    expect(stopUsageLimitResumeAll()).toBe(true);
    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);
    await _usageLimitResumeRunDoneForTests();

    expect(world.answers).toEqual([]);
    expect(getUsageLimitHoldSnapshot().run).toMatchObject({ state: 'done', results: [] });
    expect(stopUsageLimitResumeAll()).toBe(false);
  });

  it('resumes one entry at a time, and Stop prevents the next one', async () => {
    holdAgents('agent-a', 'agent-b', 'agent-c');
    await scanUsageLimitHolds();
    const first = deferred<DeliveryResult>();
    world.deliver = (target) => (target === 'agent-a' ? first.promise : Promise.resolve({ ok: true, knownNotDelivered: false }));

    startUsageLimitResumeAll('operator');
    await vi.advanceTimersByTimeAsync(DIALOG_CLOSE_WAIT_MS * 5);
    expect(world.answers.map((answer) => answer.session)).toEqual(['agent-a']);

    first.resolve({ ok: true, knownNotDelivered: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.answers.map((answer) => answer.session)).toEqual(['agent-a', 'agent-b']);
    expect(getUsageLimitHoldSnapshot().run?.current).toBe('agent-b');

    stopUsageLimitResumeAll();
    await finishRun();
    expect(world.answers.map((answer) => answer.session)).toEqual(['agent-a', 'agent-b']);
    expect(getUsageLimitHoldSnapshot().run?.results.map((entry) => entry.id)).toEqual(['agent-a', 'agent-b']);
    expect(entryOf('agent-c')?.state).toBe('blocked');
  });

  it('keeps an entry answering through a scan while the menu answer is pending', async () => {
    holdAgents('agent-a');
    await scanUsageLimitHolds();
    const answer = deferred<{ ok: boolean; error?: string }>();
    world.answer = () => answer.promise;

    startUsageLimitResumeAll('operator');
    await vi.advanceTimersByTimeAsync(0);
    expect(entryOf('agent-a')?.state).toBe('answering');

    world.screens.set('agent-a', PROMPT);
    await scanUsageLimitHolds();
    expect(entryOf('agent-a')?.state).toBe('answering');

    answer.resolve({ ok: true });
    await finishRun();
    expect(world.deliveries).toHaveLength(1);
  });

  it('keeps an entry message-owed through a scan between the answer and the delivery', async () => {
    holdAgents('agent-a');
    await scanUsageLimitHolds();

    startUsageLimitResumeAll('operator');
    await vi.advanceTimersByTimeAsync(0);
    expect(entryOf('agent-a')?.state).toBe('message-owed');

    // The answered menu can stay on screen for a moment; the same headline is the same limit event.
    await scanUsageLimitHolds();
    expect(entryOf('agent-a')?.state).toBe('message-owed');
    world.screens.set('agent-a', PROMPT);
    await scanUsageLimitHolds();
    expect(entryOf('agent-a')?.state).toBe('message-owed');

    await finishRun();
    expect(world.deliveries).toHaveLength(1);
    expect(entries()).toEqual([]);
  });

  it('restores blocked and sends nothing when the answer fails or is unconfirmed', async () => {
    holdAgents('agent-a', 'agent-b');
    await scanUsageLimitHolds();
    world.answer = async (session) => (session === 'agent-a'
      ? { ok: false, error: 'The choice menu changed since the card was rendered — refresh and re-answer' }
      : { ok: false, error: 'Keystrokes were sent but the menu is still on screen — answer it from the terminal' });

    startUsageLimitResumeAll('operator');
    await finishRun();

    expect(world.deliveries).toEqual([]);
    expect(entryOf('agent-a')).toMatchObject({ state: 'blocked', lastError: expect.stringContaining('menu changed') });
    expect(entryOf('agent-b')).toMatchObject({ state: 'blocked', lastError: expect.stringContaining('still on screen') });
    expect(getUsageLimitHoldSnapshot().run?.results.map((entry) => entry.outcome)).toEqual(['failed', 'failed']);
  });

  it('keeps a delivery refused before typing message-owed, retries it, and fails it after three attempts', async () => {
    world.realAgentDelivery = true;
    _resetUsageLimitHoldForTests(deps());
    holdAgents('agent-a');
    await scanUsageLimitHolds();
    messaging.messageAgent.mockResolvedValue({ delivered: false, queuedToMail: true, reason: 'refused: agent_blocked (a dialog is open)' });

    startUsageLimitResumeAll('operator');
    await finishRun();
    expect(messaging.messageAgent).toHaveBeenCalledWith('agent-a', USAGE_LIMIT_RESUME_MESSAGE, 'usage-limit-resume');
    expect(entryOf('agent-a')).toMatchObject({ state: 'message-owed', lastError: 'refused: agent_blocked (a dialog is open)' });

    for (let attempt = 2; attempt <= 3; attempt += 1) {
      await vi.advanceTimersByTimeAsync(MESSAGE_RETRY_MS);
      startUsageLimitResumeAll('operator');
      await finishRun();
    }
    expect(world.answers).toHaveLength(1);
    expect(messaging.messageAgent).toHaveBeenCalledTimes(3);
    expect(entryOf('agent-a')).toMatchObject({ state: 'failed' });
    expect(startUsageLimitResumeAll('operator')).toEqual({ started: false, reason: 'nothing-to-resume' });
  });

  it('marks an injected-but-unconfirmed agent delivery failed and never re-sends it', async () => {
    world.realAgentDelivery = true;
    _resetUsageLimitHoldForTests(deps());
    holdAgents('agent-a');
    await scanUsageLimitHolds();
    messaging.messageAgent.mockResolvedValue({ delivered: false, queuedToMail: true, reason: 'delivery not confirmed in the transcript' });

    startUsageLimitResumeAll('operator');
    await finishRun();

    expect(entryOf('agent-a')).toMatchObject({
      state: 'failed',
      lastError: 'may have been delivered; not re-sent: delivery not confirmed in the transcript',
    });
    expect(startUsageLimitResumeAll('operator')).toEqual({ started: false, reason: 'nothing-to-resume' });
    await scanUsageLimitHolds();
    expect(entryOf('agent-a')?.state).toBe('failed');
    expect(messaging.messageAgent).toHaveBeenCalledTimes(1);
  });

  it('marks a throwing agent delivery failed', async () => {
    world.realAgentDelivery = true;
    _resetUsageLimitHoldForTests(deps());
    holdAgents('agent-a');
    await scanUsageLimitHolds();
    messaging.messageAgent.mockRejectedValue(new Error('herdr socket closed'));

    startUsageLimitResumeAll('operator');
    await finishRun();

    expect(entryOf('agent-a')).toMatchObject({ state: 'failed', lastError: 'may have been delivered; not re-sent: herdr socket closed' });
  });

  it('marks a conversation 503 failed, and retries a 409', async () => {
    world.realConversationDelivery = true;
    _resetUsageLimitHoldForTests(deps());
    world.conversations = [conversation('a'), conversation('b')];
    world.screens.set('conv-a', MENU);
    world.screens.set('conv-b', MENU);
    await scanUsageLimitHolds();
    conversationDoor.handleConversationMessage.mockImplementation(async (name: string) => (name === 'a'
      ? jsonResponse({ error: 'delivery not confirmed' }, { status: 503 })
      : jsonResponse({ error: 'busy' }, { status: 409 })));

    startUsageLimitResumeAll('operator');
    await finishRun();

    expect(entryOf('a')).toMatchObject({ state: 'failed', lastError: 'may have been delivered; not re-sent: delivery not confirmed' });
    expect(entryOf('b')).toMatchObject({ state: 'message-owed', lastError: 'busy' });
  });

  it('leaves a pending scheduled message to its tick after a reset-time answer', async () => {
    world.conversations = [conversation('lane-a', { laneKey: 'lane-a' })];
    world.screens.set('conv-lane-a', MENU);
    world.scheduledHeads.set('lane-a', 'pending');
    await scanUsageLimitHolds();

    startUsageLimitResumeAll('reset-time', ['lane-a']);
    await finishRun();

    expect(world.answers).toHaveLength(1);
    expect(world.deliveries).toEqual([]);
    expect(world.scheduledSends).toEqual([]);
    expect(getUsageLimitHoldSnapshot().run?.results[0]).toMatchObject({ id: 'lane-a', outcome: 'menu-only' });
    expect(entries()).toEqual([]);
  });

  it('sends a pending scheduled message now, after the dialog settles, on an operator run', async () => {
    world.conversations = [conversation('myn')];
    world.screens.set('conv-myn', MENU);
    world.scheduledHeads.set('myn', 'pending');
    await scanUsageLimitHolds();

    startUsageLimitResumeAll('operator');
    await vi.advanceTimersByTimeAsync(DIALOG_CLOSE_WAIT_MS - 1);
    expect(world.answers).toHaveLength(1);
    expect(world.scheduledSends).toEqual([]);

    await finishRun();
    expect(world.scheduledSends).toEqual(['myn']);
    expect(world.deliveries).toEqual([]);
    expect(getUsageLimitHoldSnapshot().run?.results[0]).toMatchObject({ id: 'myn', outcome: 'resumed' });
  });

  it('reports an entry the scan already cleared as already-clear', async () => {
    holdAgents('agent-a', 'agent-b');
    await scanUsageLimitHolds();
    const first = deferred<DeliveryResult>();
    world.deliver = (target) => (target === 'agent-a' ? first.promise : Promise.resolve({ ok: true, knownNotDelivered: false }));

    startUsageLimitResumeAll('operator');
    await vi.advanceTimersByTimeAsync(DIALOG_CLOSE_WAIT_MS);
    world.screens.set('agent-b', PROMPT);
    await scanUsageLimitHolds();
    first.resolve({ ok: true, knownNotDelivered: false });
    await finishRun();

    expect(getUsageLimitHoldSnapshot().run?.results).toEqual([
      { id: 'agent-a', outcome: 'resumed' },
      { id: 'agent-b', outcome: 'already-clear' },
    ]);
  });

  it('refuses a second run while one runs, and a run with nothing to resume', async () => {
    expect(startUsageLimitResumeAll('operator')).toEqual({ started: false, reason: 'nothing-to-resume' });
    holdAgents('agent-a');
    await scanUsageLimitHolds();
    world.band = 'soft';
    expect(startUsageLimitResumeAll('operator')).toEqual({ started: true, count: 1 });
    expect(startUsageLimitResumeAll('operator')).toEqual({ started: false, reason: 'running' });
    stopUsageLimitResumeAll();
    await vi.advanceTimersByTimeAsync(PRESSURE_WAIT_MS);
  });
});

describe('automatic resume at the reset time', () => {
  const RESET_MS = Date.parse(RESET_ISO);

  beforeEach(() => {
    world.nowMs = null;
  });

  /** One tick at `ms` (the scan, then the automatic step), and the run it starts. */
  async function tickAt(ms: number): Promise<void> {
    vi.setSystemTime(ms);
    await scanUsageLimitHolds();
    startDueAutoResumes();
    await finishRun();
  }

  it('resumes an auto entry once, only after the reset plus a minute', async () => {
    holdAgents('agent-a');
    await tickAt(NOW);
    expect(entryOf('agent-a')).toMatchObject({ resumeMode: 'auto', resetsAt: RESET_ISO });

    await tickAt(RESET_MS + 59_000);
    expect(world.answers).toEqual([]);

    await tickAt(RESET_MS + 61_000);
    expect(world.answers.map((answer) => answer.session)).toEqual(['agent-a']);
    expect(world.deliveries).toEqual([{ target: 'agent-a', text: USAGE_LIMIT_RESUME_MESSAGE }]);
    expect(getUsageLimitHoldSnapshot().run).toMatchObject({ trigger: 'reset-time', state: 'done' });
  });

  it('waits for the operator on a menu first seen more than 30 minutes after its reset (security review 3)', async () => {
    world.agents = [{ id: 'agent-a', issueId: 'PAN-1', role: 'work', workspace: null }];
    world.screens.set('agent-a', MENU);
    world.agentTranscripts.set('agent-a', { resetsAt: RESET_ISO, window: 'seven_day', source: 'quota-limits' });
    await tickAt(RESET_MS + 45 * 60_000);
    expect(entryOf('agent-a')?.resumeMode).toBe('operator');
    await tickAt(RESET_MS + 50 * 60_000);
    expect(world.answers).toEqual([]);
  });

  it('waits for the operator after three automatic menu resumes in 24 h (security review 3)', async () => {
    world.agents = [{ id: 'agent-a', issueId: 'PAN-1', role: 'work', workspace: null }];
    world.screens.set('agent-a', MENU);
    const limitAt = (ms: number) => world.agentTranscripts.set('agent-a', {
      resetsAt: new Date(ms + 10 * 60_000).toISOString(), window: 'seven_day', source: 'quota-limits',
    });
    let at = NOW;
    for (let round = 1; round <= 3; round += 1) {
      limitAt(at);
      await tickAt(at);
      expect(entryOf('agent-a')?.resumeMode).toBe('auto');
      at += 11 * 60_000;
      await tickAt(at);
    }
    expect(world.deliveries).toHaveLength(3);
    limitAt(at);
    await tickAt(at);
    expect(entryOf('agent-a')?.resumeMode).toBe('operator');
    await tickAt(at + 11 * 60_000);
    expect(world.deliveries).toHaveLength(3);
  });

  it('runs the automatic step on the interval tick', async () => {
    holdAgents('agent-a');
    startUsageLimitHold(deps());
    await vi.advanceTimersByTimeAsync(0);
    expect(entries()).toHaveLength(1);
    expect(world.answers).toEqual([]);

    vi.setSystemTime(RESET_MS + 61_000);
    await vi.advanceTimersByTimeAsync(USAGE_LIMIT_HOLD_TICK_MS + DIALOG_CLOSE_WAIT_MS);
    await _usageLimitResumeRunDoneForTests();

    expect(world.answers.map((answer) => answer.session)).toEqual(['agent-a']);
    expect(world.deliveries).toHaveLength(1);
  });

  it('never resumes an operator conversation from a tick', async () => {
    world.conversations = [conversation('myn-coordinator')];
    world.screens.set('conv-myn-coordinator', MENU);
    await tickAt(NOW);

    await tickAt(RESET_MS + 61_000);
    await tickAt(RESET_MS + 10 * 60_000);

    expect(world.answers).toEqual([]);
    expect(getUsageLimitHoldSnapshot().run).toBeNull();
    expect(entryOf('myn-coordinator')).toMatchObject({ resumeMode: 'operator', state: 'blocked' });
  });

  it('starts no automatic run while the Deacon is frozen or the env switch is set', async () => {
    holdAgents('agent-a');
    world.frozen = true;
    await tickAt(NOW);

    await tickAt(RESET_MS + 61_000);
    expect(world.answers).toEqual([]);
    expect(getUsageLimitHoldSnapshot().autoResumeEnabled).toBe(false);

    world.frozen = false;
    vi.stubEnv('OVERDECK_DISABLE_USAGE_LIMIT_AUTO_RESUME', '1');
    await tickAt(RESET_MS + 2 * 60_000);
    expect(world.answers).toEqual([]);
    expect(getUsageLimitHoldSnapshot()).toMatchObject({ run: null, autoResumeEnabled: false });
  });

  it('attempts each reset instant once, even when the attempt fails', async () => {
    holdAgents('agent-a');
    world.answer = async () => ({ ok: false, error: 'The choice menu is no longer on screen' });
    await tickAt(NOW);

    await tickAt(RESET_MS + 61_000);
    await tickAt(RESET_MS + 2 * 60_000);
    await tickAt(RESET_MS + 30 * 60_000);

    expect(world.answers).toHaveLength(1);
    expect(entryOf('agent-a')).toMatchObject({ state: 'blocked' });
  });

  it('skips an agent whose issue is paused', async () => {
    holdAgents('agent-a');
    world.paused.add('PAN-1');
    await tickAt(NOW);

    await tickAt(RESET_MS + 61_000);

    expect(world.answers).toEqual([]);
    expect(getUsageLimitHoldSnapshot().run?.results).toEqual([{ id: 'agent-a', outcome: 'skipped', reason: 'issue paused' }]);
  });

  it('retries a message-owed delivery 60 s after the failed attempt', async () => {
    holdAgents('agent-a');
    let refusals = 1;
    world.deliver = async () => (refusals-- > 0
      ? { ok: false, knownNotDelivered: true, error: 'refused: agent_blocked' }
      : { ok: true, knownNotDelivered: false });
    await tickAt(NOW);

    await tickAt(RESET_MS + 61_000);
    expect(entryOf('agent-a')?.state).toBe('message-owed');
    const failedAt = Date.now();

    await tickAt(failedAt + 30_000);
    expect(world.deliveries).toHaveLength(1);

    await tickAt(failedAt + MESSAGE_RETRY_MS);
    expect(world.deliveries).toHaveLength(2);
    expect(world.answers).toHaveLength(1);
    expect(entries()).toEqual([]);
  });
});
