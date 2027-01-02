/**
 * PAN-8540: an activity event from before the end of a Claude Code turn does not keep that turn running. The
 * transcripts are real files, the events go through the read model's reducer into the mirror that
 * `readConversationWork` reads, and the clock is fixed.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyEvent, INITIAL_READ_MODEL_STATE, type DomainEvent, type ReadModelState } from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { localTimestamp } from '../../../../sync-sources/hooks/lib/context.js';
import { summarizeConversationActivity } from '../../../dashboard/server/services/conversation/activity-summary.js';
import { setAgentRuntimeMirror } from '../../agent-runtime-mirror.js';
import { readConversationWork } from '../conversation-working.js';

const SESSION = 'conv-working';
const CLAUDE = { tmuxSession: SESSION, harness: 'claude-code' } as const;

/** A time on the day of the test: `at('01.700')` is 1.7 s after 10:00. */
const at = (seconds: string): string => `2027-01-02T10:00:${seconds.padStart(6, '0')}Z`;

let dir: string;
let state: ReadModelState;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(at('30.000')));
  dir = await mkdtemp(join(tmpdir(), 'conversation-working-'));
  state = INITIAL_READ_MODEL_STATE;
});

afterEach(async () => {
  vi.useRealTimers();
  Effect.runSync(setAgentRuntimeMirror({}));
  await rm(dir, { recursive: true, force: true });
});

/** The events count in the order of their arrival, whatever time they tell. */
function arrives(activity: 'working' | 'idle', timestamp: string, hookName?: string): void {
  state = applyEvent(state, {
    type: 'agent.activity_changed',
    sequence: state.sequence + 1,
    timestamp,
    payload: { agentId: SESSION, activity, ...(hookName ? { hookName } : {}) },
  } as DomainEvent);
  Effect.runSync(setAgentRuntimeMirror(state.agentRuntimeById));
}

/** The supervisor tells milliseconds: the time of its Enter. */
const turnStarted = (seconds: string): void => arrives('working', at(seconds));
/** A hook tells whole seconds, with the offset of the computer. */
const stopHook = (seconds: string, activity: 'working' | 'idle' = 'idle'): void =>
  arrives(activity, localTimestamp(new Date(at(seconds))), 'Stop');

async function transcript(records: readonly object[], name = 'session.jsonl'): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  return file;
}

/** Claude Code's transcript of one finished turn. */
const finishedTurn = (endedAt: string): Promise<string> => transcript([
  { type: 'user', uuid: 'u1', timestamp: at('00.300'), message: { role: 'user', content: 'Make a game' } },
  { type: 'assistant', uuid: 'a1', timestamp: at(endedAt), message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } },
]);

const isWorking = async (file: string): Promise<boolean> => (await readConversationWork(CLAUDE, file)).isWorking;

describe('readConversationWork after the end of a Claude Code turn (PAN-8540)', () => {
  it('a start that arrives after the Stop of its turn does not keep the turn running', async () => {
    const file = await finishedTurn('01.010');
    stopHook('01.400');
    turnStarted('00.960');

    expect(await isWorking(file)).toBe(false);
  });

  it('an end that never arrives does not keep the turn running', async () => {
    const file = await finishedTurn('01.700');
    turnStarted('00.200');

    expect(await readConversationWork(CLAUDE, file)).toEqual({ isWorking: false, currentTool: null, isKnown: true });
  });

  it('the event counts until it is 5 s old', async () => {
    const file = await finishedTurn('01.700');
    turnStarted('00.200');

    vi.setSystemTime(new Date(at('05.199')));
    expect(await isWorking(file)).toBe(true);

    vi.setSystemTime(new Date(at('05.200')));
    expect(await isWorking(file)).toBe(false);
  });

  it('a Stop that says that a subagent runs, in the second of the end, keeps it running', async () => {
    const file = await finishedTurn('01.300');
    turnStarted('00.200');
    stopHook('01.800', 'working');

    expect(await isWorking(file)).toBe(true);
  });

  it('an event in the same second as the end keeps it running', async () => {
    const file = await finishedTurn('01.900');
    turnStarted('01.100');

    expect(await isWorking(file)).toBe(true);
  });

  it('a later message runs also before its row is in the transcript', async () => {
    const file = await finishedTurn('01.700');
    turnStarted('00.200');
    stopHook('01.900');
    turnStarted('10.000');

    expect(await isWorking(file)).toBe(true);
  });

  it('an unfinished turn keeps running', async () => {
    const file = await transcript([
      { type: 'user', uuid: 'u1', timestamp: at('00.300'), message: { role: 'user', content: 'Make a game' } },
    ]);
    turnStarted('00.200');

    expect(await isWorking(file)).toBe(true);
    expect((await summarizeConversationActivity(file, { harness: 'claude-code' })).turnEndedAtMs).toBeNull();
  });

  it('the summary of a finished Claude Code turn tells when it ended', async () => {
    const file = await finishedTurn('01.700');

    expect((await summarizeConversationActivity(file, { harness: 'claude-code' })).turnEndedAtMs).toBe(Date.parse(at('01.700')));
  });
});

describe('readConversationWork for the other programs (PAN-8540)', () => {
  const finished: Record<string, readonly object[]> = {
    pi: [
      { type: 'session', id: 's1', timestamp: at('00.000') },
      { type: 'message', id: 'u1', timestamp: at('00.300'), message: { role: 'user', content: [{ type: 'text', text: 'Make a game' }] } },
      { type: 'message', id: 'a1', timestamp: at('01.700'), message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], stopReason: 'stop' } },
    ],
    codex: [
      { timestamp: at('00.000'), type: 'session_meta', payload: { id: 's1', cwd: '/tmp' } },
      { timestamp: at('00.300'), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { timestamp: at('00.300'), type: 'event_msg', payload: { type: 'user_message', message: 'Make a game' } },
      { timestamp: at('01.700'), type: 'event_msg', payload: { type: 'agent_message', message: 'Done.' } },
      { timestamp: at('01.700'), type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Done.' } },
    ],
    acp: [
      { timestamp: at('00.300'), role: 'user', content: 'Make a game', source: 'orchestrator' },
      { timestamp: at('01.700'), role: 'assistant', content: 'Done.', source: 'agent' },
      { timestamp: at('01.700'), role: 'system', content: '', source: 'agent', event: 'turn_completed', stopReason: 'end_turn' },
    ],
  };

  it.each(Object.keys(finished))('%s: a finished transcript gives no time of its end', async (harness) => {
    const file = await transcript(finished[harness]!, `${harness}.jsonl`);

    const summary = await summarizeConversationActivity(file, { harness });

    expect(summary.turnEnded).toBe(true);
    expect(summary.turnEndedAtMs).toBeNull();
  });

  it('a Pi conversation answers as its activity says', async () => {
    const file = await transcript(finished.pi!, 'pi.jsonl');
    turnStarted('00.200');

    expect((await readConversationWork({ tmuxSession: SESSION, harness: 'pi' }, file)).isWorking).toBe(true);
  });
});
