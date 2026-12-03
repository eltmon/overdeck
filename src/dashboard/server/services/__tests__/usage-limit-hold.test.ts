/**
 * PAN-5856: the usage-limit hold service. The scan that finds Claude Code
 * sessions stopped at the usage-limit menu, the reset instant it records
 * (transcript first, else the menu text anchored at first sight), the resume
 * mode, and the primary-dashboard-only start.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import type { TerminalBackend } from '../../../../lib/terminal-backends/types.js';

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

const {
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
  nowMs: number;
  agents: LiveHoldAgent[];
  conversations: LegacyConversation[];
  screens: Map<string, string | Error>;
  agentTranscripts: Map<string, TranscriptLimit>;
  listError: Error | null;
  reads: string[];
}

let world: World;

function deps(): Partial<UsageLimitHoldDeps> {
  return {
    now: () => world.nowMs,
    sleep: async () => undefined,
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
    isFrozen: () => false,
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
  };
  _resetUsageLimitHoldForTests(deps());
});

afterEach(() => {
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
    _resetUsageLimitHoldForTests({ ...deps(), isFrozen: () => true });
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
