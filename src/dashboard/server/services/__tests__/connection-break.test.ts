/** PAN-7651: a session whose connection to Claude broke goes on by itself, one after the other. */
import type { ConnectionBreakEntry } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONNECTION_BREAK_CONTINUE_TEXT, type ConnectionReading } from '../../../../lib/agents/connection-break.js';
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import {
  CONNECTION_BREAK_TICK_MS,
  _resetConnectionBreaksForTests,
  getConnectionBreakSnapshot,
  runConnectionBreakPass,
  type ConnectionBreakDeps,
} from '../connection-break.js';
import type { LiveHoldAgent } from '../usage-limit-hold-sources.js';

const START = Date.parse('2026-12-29T12:00:00.000Z');
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const WENT_ON: ConnectionReading = { found: null, waiting: false };
const WAITING: ConnectionReading = { found: null, waiting: true };
const broke = (key: string, atMs: number, tries = 0): ConnectionReading =>
  ({ found: { key, at: new Date(atMs).toISOString(), tries }, waiting: false });

let transcripts: Map<string, ConnectionReading>;
let agents: LiveHoldAgent[];
let conversations: LegacyConversation[];
/** The stored sender records: they outlive a restart of the dashboard. */
let records: [session: string, atMs: number][];
/** Every message with the second it was sent at. */
let sent: Array<[session: string, second: number]>;
let deps: { [K in keyof ConnectionBreakDeps]: ReturnType<typeof vi.fn> };
/** What a message does to the transcript of the session that gets it. */
let onSend: (session: string) => void;

const seconds = (): number => (Date.now() - START) / SECOND;
const agent = (id: string, overrides: Partial<LiveHoldAgent> = {}): LiveHoldAgent => ({
  id, issueId: id.replace(/^agent-/, '').toUpperCase(), role: 'work', harness: 'claude-code', model: 'claude-opus-5-5', workspace: '/w', ...overrides,
} as LiveHoldAgent);
const conversation = (name: string, overrides: Partial<LegacyConversation> = {}): LegacyConversation => ({
  name, tmuxSession: `conv-${name}`, title: null, issueId: null, laneKey: null, startedBy: 'operator', harness: 'claude-code', model: 'claude-opus-5-5', ...overrides,
} as LegacyConversation);
const entries = (): readonly ConnectionBreakEntry[] => getConnectionBreakSnapshot().entries;
const states = (): string[] => entries().map((entry) => entry.state);

/** Passes at the real interval for `ms`, the first one after one interval. */
async function run(ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += CONNECTION_BREAK_TICK_MS) {
    await vi.advanceTimersByTimeAsync(CONNECTION_BREAK_TICK_MS);
    await runConnectionBreakPass();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  transcripts = new Map();
  agents = [];
  conversations = [];
  sent = [];
  onSend = (session) => transcripts.set(session, WAITING);
  records = [];
  const deliver = async (session: string) => {
    sent.push([session, seconds()]);
    records.push([session, Date.now()]);
    onSend(session);
    return { ok: true, knownNotDelivered: false };
  };
  deps = {
    now: vi.fn(() => Date.now()),
    listAgents: vi.fn(async () => agents),
    listConversations: vi.fn(async () => conversations),
    readAgent: vi.fn(async ({ id }: LiveHoldAgent) => transcripts.get(id) ?? WENT_ON),
    readConversation: vi.fn(async ({ tmuxSession }: LegacyConversation) => transcripts.get(tmuxSession) ?? WENT_ON),
    operatorNeverWrote: vi.fn(async () => true),
    isFrozen: vi.fn(() => false),
    isStartHeld: vi.fn(() => false),
    issuePaused: vi.fn(() => false),
    agentPaused: vi.fn(() => false),
    canType: vi.fn(async () => true),
    hasRoute: vi.fn(async () => true),
    hostResting: vi.fn(() => false),
    networkAnswers: vi.fn(async () => true),
    deliverToAgent: vi.fn(deliver),
    deliverToConversation: vi.fn((name: string) => deliver(`conv-${name}`)),
    sentAfter: vi.fn((session: string, afterMs: number) => records.findLast(([to, at]) => to === session && at > afterMs)?.[1] ?? null),
    recordUnclear: vi.fn((session: string) => void records.push([session, Date.now()])),
    announce: vi.fn(async () => 'appended'),
  };
  _resetConnectionBreaksForTests(deps as unknown as ConnectionBreakDeps);
});

afterEach(() => {
  _resetConnectionBreaksForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a turn that broke off', () => {
  it.each(['work', 'plan', 'review'])('goes on by itself after 30 s with one message (%s agent)', async (role) => {
    agents = [agent('agent-pan-1', { role } as Partial<LiveHoldAgent>)];
    transcripts.set('agent-pan-1', broke('a', START));
    await run(15 * SECOND);
    expect(sent).toEqual([]);
    expect(entries()).toMatchObject([{ session: 'agent-pan-1', label: `PAN-1 ${role}`, issueId: 'PAN-1', state: 'continuing', tries: 0, reason: null }]);
    await run(15 * SECOND);
    expect(sent).toEqual([['agent-pan-1', 30]]);
    expect(deps.deliverToAgent).toHaveBeenCalledWith('agent-pan-1', CONNECTION_BREAK_CONTINUE_TEXT, 'connection-break:a');
    transcripts.set('agent-pan-1', WENT_ON);
    await run(10 * MINUTE);
    expect(sent).toHaveLength(1);
    expect(entries()).toEqual([]);
    expect(deps.announce).not.toHaveBeenCalled();
  });

  it('goes on although another session has a model that Overdeck does not know', async () => {
    agents = [agent('agent-pan-1'), agent('agent-pan-2', { model: 'no-such-model' })];
    transcripts.set('agent-pan-1', broke('a', START)).set('agent-pan-2', broke('b', START));
    await run(30 * SECOND);
    expect(sent).toEqual([['agent-pan-1', 30]]);
    expect(entries()).toHaveLength(1);
  });

  it('is one entry, as an agent, although the sequencer has a conversation row on the same session', async () => {
    agents = [agent('sequencer-demo', { role: 'sequencer', issueId: null })];
    conversations = [conversation('sequencer-demo', { tmuxSession: 'sequencer-demo', startedBy: 'unknown' as LegacyConversation['startedBy'] })];
    transcripts.set('sequencer-demo', broke('a', START));
    await run(30 * SECOND);
    expect(entries()).toMatchObject([{ session: 'sequencer-demo', kind: 'agent', state: 'continuing' }]);
    expect(sent).toEqual([['sequencer-demo', 30]]);
  });

  it('gets growing pauses when it breaks again, and Needs you says it once after five tries', async () => {
    agents = [agent('agent-pan-1')];
    let tries = 0;
    transcripts.set('agent-pan-1', broke('k0', START));
    onSend = (session) => { tries += 1; transcripts.set(session, broke(`k${tries}`, Date.now(), tries)); };
    await run(60 * MINUTE);
    const at = sent.map(([, second]) => second);
    expect(at).toHaveLength(5);
    const pauses = at.map((second, i) => second - (at[i - 1] ?? 0));
    expect(pauses[0]).toBe(30);
    [60, 120, 300, 600].forEach((least, i) => {
      expect(pauses[i + 1]).toBeGreaterThanOrEqual(least);
      expect(pauses[i + 1]).toBeLessThanOrEqual(least + 30);
    });
    expect(entries()).toMatchObject([{ state: 'gave-up', reason: 'tries', tries: 5 }]);
    expect(deps.announce).toHaveBeenCalledTimes(1);
  });

  it('is left alone when it went on by itself, or somebody wrote, before the message', async () => {
    agents = [agent('agent-pan-1')];
    transcripts.set('agent-pan-1', broke('a', START));
    await run(15 * SECOND);
    deps.networkAnswers.mockImplementation(async () => { transcripts.set('agent-pan-1', WENT_ON); return true; });
    await run(5 * MINUTE);
    expect(sent).toEqual([]);
    expect(entries()).toEqual([]);
  });

  it('gets nothing typed while its pane waits at a dialog', async () => {
    agents = [agent('agent-pan-1')];
    transcripts.set('agent-pan-1', broke('a', START));
    deps.canType.mockResolvedValue(false);
    await run(5 * MINUTE);
    expect(sent).toEqual([]);
    deps.canType.mockResolvedValue(true);
    await run(15 * SECOND);
    expect(sent).toHaveLength(1);
  });

  it('leaves an error of another kind, and an agent it does not cover, alone', async () => {
    agents = [agent('agent-pan-1'), agent('agent-pan-2', { model: 'gpt-5.5' }), agent('agent-pan-3', { harness: 'codex' })];
    transcripts.set('agent-pan-2', broke('b', START));
    transcripts.set('agent-pan-3', broke('c', START));
    await run(5 * MINUTE);
    expect(sent).toEqual([]);
    expect(entries()).toEqual([]);
    expect(deps.networkAnswers).not.toHaveBeenCalled();
  });
});

describe('the network', () => {
  it('is away for ten minutes: at most six checks, no message, no try used, and then it goes on', async () => {
    agents = [agent('agent-pan-1'), agent('agent-pan-2')];
    transcripts.set('agent-pan-1', broke('a', START));
    transcripts.set('agent-pan-2', broke('b', START));
    deps.networkAnswers.mockResolvedValue(false);
    await run(10 * MINUTE);
    expect(deps.networkAnswers.mock.calls.length).toBeLessThanOrEqual(6);
    expect(sent).toEqual([]);
    expect(states()).toEqual(['offline', 'offline']);
    deps.networkAnswers.mockResolvedValue(true);
    await run(5 * MINUTE);
    expect(sent[0]![0]).toBe('agent-pan-1');
    expect(entries().every((entry) => entry.tries === 0 && entry.state !== 'gave-up')).toBe(true);
  });

  it('is asked nothing without a default route, and at once when the route is back', async () => {
    agents = [agent('agent-pan-1')];
    transcripts.set('agent-pan-1', broke('a', START));
    deps.hasRoute.mockResolvedValue(false);
    await run(10 * MINUTE);
    expect(deps.networkAnswers).not.toHaveBeenCalled();
    expect(states()).toEqual(['offline']);
    deps.hasRoute.mockResolvedValue(true);
    await run(15 * SECOND);
    expect(sent).toHaveLength(1);
  });

  it('is asked nothing while the network door rests the host, or while no session is broken', async () => {
    agents = [agent('agent-pan-1')];
    await run(5 * MINUTE);
    transcripts.set('agent-pan-1', broke('a', Date.now()));
    deps.hostResting.mockReturnValue(true);
    await run(5 * MINUTE);
    expect(deps.networkAnswers).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
});

describe('several sessions', () => {
  beforeEach(() => {
    agents = ['agent-pan-1', 'agent-pan-2', 'agent-pan-3'].map((id) => agent(id));
    agents.forEach(({ id }, i) => transcripts.set(id, broke(id, START + i)));
  });

  it('go on one after the other, each once the one before it answered', async () => {
    await run(2 * MINUTE);
    expect(sent.map(([id]) => id)).toEqual(['agent-pan-1']);
    transcripts.set('agent-pan-1', WENT_ON);
    await run(30 * SECOND);
    expect(sent.map(([id]) => id)).toEqual(['agent-pan-1', 'agent-pan-2']);
    transcripts.set('agent-pan-2', WENT_ON);
    await run(30 * SECOND);
    expect(sent.map(([id]) => id)).toEqual(['agent-pan-1', 'agent-pan-2', 'agent-pan-3']);
  });

  it('wait together when the first one breaks again', async () => {
    onSend = (session) => transcripts.set(session, broke('again', Date.now(), 1));
    await run(45 * SECOND);
    expect(sent).toEqual([['agent-pan-1', 30]]);
    await run(15 * SECOND);
    expect(sent).toHaveLength(1);
    onSend = (session) => transcripts.set(session, WAITING);
    await run(30 * SECOND);
    expect(sent.map(([id]) => id)).toEqual(['agent-pan-1', 'agent-pan-2']);
  });

  it('are not held up for longer than three minutes by one that does not answer', async () => {
    await run(30 * SECOND + 3 * MINUTE);
    expect(sent.map(([id]) => id)).toEqual(['agent-pan-1', 'agent-pan-2']);
  });
});

describe('what happens in the last moment', () => {
  beforeEach(() => {
    agents = [agent('agent-pan-1'), agent('agent-pan-2')];
    transcripts.set('agent-pan-1', broke('a', START)).set('agent-pan-2', broke('b', START + 1));
  });

  it('one that waits at a dialog holds nobody up, and alone it costs no network check', async () => {
    deps.canType.mockImplementation((async (session: string) => session !== 'agent-pan-1') as never);
    await run(5 * MINUTE);
    expect(sent.map(([id]) => id)).toEqual(['agent-pan-2']);
    transcripts.set('agent-pan-2', WENT_ON);
    await run(30 * SECOND);
    deps.networkAnswers.mockClear();
    await run(10 * MINUTE);
    expect(deps.networkAnswers).not.toHaveBeenCalled();
    deps.canType.mockResolvedValue(true);
    await run(15 * SECOND);
    expect(sent.map(([id]) => id)).toEqual(['agent-pan-2', 'agent-pan-1']);
  });

  it('types nothing when Overdeck was paused during the network check', async () => {
    deps.networkAnswers.mockImplementation(async () => { deps.isFrozen.mockReturnValue(true); return true; });
    await run(5 * MINUTE);
    expect(sent).toEqual([]);
    expect(states()).toEqual(['held', 'held']);
  });

  it('types nothing into a conversation in which the operator wrote during the network check', async () => {
    agents = [];
    conversations = [conversation('talk', { startedBy: 'agent' })];
    transcripts.set('conv-talk', broke('c', START));
    deps.networkAnswers.mockImplementation(async () => { deps.operatorNeverWrote.mockResolvedValue(false); return true; });
    await run(5 * MINUTE);
    expect(sent).toEqual([]);
    expect(states()).toEqual(['operator']);
  });
});

describe('a message that did not arrive', () => {
  beforeEach(() => {
    agents = [agent('agent-pan-1')];
    transcripts.set('agent-pan-1', broke('a', START));
  });

  it.each([
    ['an unclear delivery', async () => ({ ok: false, knownNotDelivered: false, error: 'timeout' })],
    ['a delivery that throws', async () => { throw new Error('ambiguous'); }],
    ['a delivered message that changes nothing for three minutes', async () => ({ ok: true, knownNotDelivered: false })],
  ])('is not sent a second time: %s', async (_name, deliver) => {
    deps.deliverToAgent.mockImplementation(deliver);
    await run(30 * MINUTE);
    expect(deps.deliverToAgent).toHaveBeenCalledTimes(1);
    expect(entries()).toMatchObject([{ state: 'gave-up', reason: 'unanswered' }]);
    expect(deps.announce).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an unclear delivery', async () => ({ ok: false, knownNotDelivered: false, error: 'refused: message_unsubmitted' })],
    ['a delivered message without an answer', async () => { records.push(['agent-pan-1', Date.now()]); return { ok: true, knownNotDelivered: false }; }],
  ])('is not sent again after a restart of the dashboard: %s', async (_name, deliver) => {
    deps.deliverToAgent.mockImplementation(deliver);
    await run(30 * SECOND);
    expect(deps.deliverToAgent).toHaveBeenCalledTimes(1);
    for (let restarts = 0; restarts < 3; restarts += 1) {
      _resetConnectionBreaksForTests(deps as unknown as ConnectionBreakDeps);
      await run(5 * MINUTE);
    }
    expect(deps.deliverToAgent).toHaveBeenCalledTimes(1);
    expect(entries()).toMatchObject([{ state: 'gave-up', reason: 'unanswered' }]);
  });

  it('gets its three minutes after a restart too, and a new break afterwards gets its own message', async () => {
    await run(30 * SECOND);
    transcripts.set('agent-pan-1', broke('a', START));
    _resetConnectionBreaksForTests(deps as unknown as ConnectionBreakDeps);
    await run(MINUTE);
    expect(states()).toEqual(['continuing']);
    transcripts.set('agent-pan-1', broke('b', Date.now(), 1));
    await run(2 * MINUTE);
    expect(sent).toHaveLength(2);
  });

  it('is not sent again when the transcript could not be read for a while', async () => {
    deps.deliverToAgent.mockResolvedValue({ ok: false, knownNotDelivered: false, error: 'timeout' });
    await run(30 * SECOND);
    deps.readAgent.mockResolvedValueOnce({ found: null, waiting: false }).mockRejectedValueOnce(new Error('EACCES'));
    await run(5 * MINUTE);
    expect(deps.deliverToAgent).toHaveBeenCalledTimes(1);
  });

  it('is announced again when the activity feed could not store it', async () => {
    deps.deliverToAgent.mockResolvedValue({ ok: false, knownNotDelivered: false, error: 'timeout' });
    deps.announce.mockResolvedValueOnce('failed');
    await run(10 * MINUTE);
    expect(deps.announce).toHaveBeenCalledTimes(2);
  });

  it('is repeated after a certain refusal, five times at most', async () => {
    deps.deliverToAgent.mockResolvedValue({ ok: false, knownNotDelivered: true, error: 'refused: agent_blocked' });
    await run(60 * MINUTE);
    expect(deps.deliverToAgent).toHaveBeenCalledTimes(5);
    expect(entries()).toMatchObject([{ state: 'gave-up', reason: 'unanswered', tries: 0 }]);
  });
});

describe('a conversation', () => {
  const setup = (overrides: Partial<LegacyConversation>) => {
    conversations = [conversation('talk', overrides)];
    transcripts.set(conversations[0]!.tmuxSession, broke('a', START));
  };

  it('of the operator is only shown, also after a day, and costs no request', async () => {
    setup({ title: 'My talk' });
    await run(5 * MINUTE);
    vi.setSystemTime(START + 25 * 60 * MINUTE);
    await run(15 * SECOND);
    expect(sent).toEqual([]);
    expect(entries()).toMatchObject([{ id: 'talk', kind: 'conversation', label: 'My talk', state: 'operator', reason: null }]);
    expect(deps.networkAnswers).not.toHaveBeenCalled();
    expect(deps.announce).not.toHaveBeenCalled();
  });

  it('that an agent started goes on by itself while the operator never wrote in it', async () => {
    setup({ startedBy: 'agent' } as Partial<LegacyConversation>);
    await run(30 * SECOND);
    expect(sent).toEqual([['conv-talk', 30]]);
    expect(deps.deliverToConversation).toHaveBeenCalledWith('talk', CONNECTION_BREAK_CONTINUE_TEXT);
  });

  it.each([
    ['the operator wrote in it', async () => false],
    ['nobody can tell', async () => { throw new Error('unreadable'); }],
  ])('that an agent started belongs to the operator when %s', async (_name, wrote) => {
    setup({ startedBy: 'agent' } as Partial<LegacyConversation>);
    deps.operatorNeverWrote.mockImplementation(wrote);
    await run(5 * MINUTE);
    expect(sent).toEqual([]);
    expect(states()).toEqual(['operator']);
  });

  it.each([
    ['a gauntlet lane', { laneKey: 'lane-1' }],
    ['the Flywheel', { name: 'flywheel', tmuxSession: 'conv-flywheel' }],
  ])('that is %s goes on by itself', async (_name, overrides) => {
    setup(overrides as Partial<LegacyConversation>);
    await run(30 * SECOND);
    expect(sent).toHaveLength(1);
  });
});

describe('a break that waits', () => {
  beforeEach(() => {
    agents = [agent('agent-pan-1')];
    transcripts.set('agent-pan-1', broke('a', START));
  });

  it.each(['isFrozen', 'isStartHeld', 'issuePaused', 'agentPaused'] as const)('says so and gets no message while %s, then goes on', async (gate) => {
    deps[gate].mockReturnValue(true);
    await run(5 * MINUTE);
    expect(states()).toEqual(['held']);
    expect(sent).toEqual([]);
    expect(deps.networkAnswers).not.toHaveBeenCalled();
    deps[gate].mockReturnValue(false);
    await run(15 * SECOND);
    expect(sent).toHaveLength(1);
  });

  it('gets no message when it is older than a day', async () => {
    transcripts.set('agent-pan-1', broke('a', START - 25 * 60 * MINUTE));
    await run(5 * MINUTE);
    expect(sent).toEqual([]);
    expect(entries()).toMatchObject([{ state: 'gave-up', reason: 'old' }]);
  });

  it('keeps its entry when the live sessions cannot be read', async () => {
    await run(15 * SECOND);
    deps.listConversations.mockRejectedValue(new Error('liveness unknown'));
    await run(5 * MINUTE);
    expect(states()).toEqual(['continuing']);
    expect(sent).toEqual([]);
  });

  it('keeps its tries over a restart of the dashboard, because they are in the transcript', async () => {
    transcripts.set('agent-pan-1', broke('e', START, 5));
    _resetConnectionBreaksForTests(deps as unknown as ConnectionBreakDeps);
    await run(15 * SECOND);
    expect(entries()).toMatchObject([{ state: 'gave-up', reason: 'tries' }]);
    expect(sent).toEqual([]);
  });
});
