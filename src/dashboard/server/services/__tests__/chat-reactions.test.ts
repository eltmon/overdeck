/**
 * PAN-8485 WI-1: what each message shows, and when its work has started. The store is a real file, and a restart is a new
 * instance over it. The transcript test reads a real file through the readers of conversations and of agents.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8485-home-'));
process.env.OVERDECK_HOME = TEST_HOME;

const transcript = vi.hoisted(() => ({ path: '' }));
vi.mock('../conversation-message-door.js', () => ({
  conversationReadDependencies: { resolveSessionFile: async () => transcript.path, shouldReportUnresolvedLiveSession: () => false },
}));
vi.mock('../../routes/agents/shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../routes/agents/shared.js')>()),
  getAgentWorkspace: async () => '/workspace/feature-pan-1',
}));
vi.mock('../../../../lib/agents/transcript-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/transcript-resolver.js')>()),
  listAgentTranscriptCandidates: async () => [{ kind: 'claude', path: transcript.path }],
}));

const { createConversation } = await import('../../../../lib/overdeck/conversations.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { buildTrackerTextEnvelope } = await import('../../../../lib/tracker/untrusted-text.js');
const { ChatReactions, ReactionRightMissing, REACTIONS_KEEP_MS, REACTIONS_TICK_MS, markerOf } = await import('../chat-reactions.js');
type Reactions = InstanceType<typeof ChatReactions>;
type Looks = import('../chat-reactions.js').ReactionLooks;
type Target = import('../chat-reactions.js').ReactionTarget;

const MINUTE = 60_000;
const M1: Target = { provider: 'slack', installationId: 'T1', eventId: 'msg:C1:1.2' };
const MARKER = '0123456789abcdef';
const AGENT = { kind: 'agent', issueId: 'PAN-1' } as const;
const TURN = { kind: 'turn', turnId: 't1' } as const;
const inConversation = (name = 'otter', marker = MARKER) => ({ kind: 'message', to: 'conversation', name, marker }) as const;

let dir: string;
let path: string;
let calls: string[];
/** What the port does with the next calls; it succeeds when there is none. */
let answers: Array<() => Promise<void>>;
let warn: MockInstance;
let running: string | null;
let status: ReturnType<Looks['turnStatus']>;
let rows: Array<{ role: string; text: string }>;
let reads: string[];
let reactions: Reactions;

const looks: Looks = {
  runningAgentOf: async (issueId) => {
    reads.push(issueId);
    return running;
  },
  messagesOf: async (to, name) => {
    reads.push(`${to} ${name}`);
    return rows;
  },
  turnStatus: () => status,
};
const port = {
  react: async (target: Target, step: string): Promise<void> => {
    calls.push(`${target.eventId} ${step}`);
    await answers.shift()?.();
  },
};
/** A new instance over the same file. */
function open(own: Looks | 'real' = looks): Reactions {
  reactions = new ChatReactions({ path: () => path, ...(own === 'real' ? {} : { looks: own }) });
  reactions.register('slack', port);
  return reactions;
}
const tick = async (): Promise<void> => {
  await reactions.tick();
  await reactions.idle();
};
const later = (ms: number): void => void vi.setSystemTime(Date.now() + ms);
const stored = async () => JSON.parse(await readFile(path, 'utf8')) as { messages: Record<string, { step: string | null; sign: unknown }>; rights: Record<string, number> };
const signOf = async (): Promise<unknown> => Object.values((await stored()).messages)[0]?.sign;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: Date.UTC(2027, 0, 1) });
  dir = await mkdtemp(join(tmpdir(), 'chat-reactions-'));
  path = join(dir, 'integrations', 'chat-reactions.json');
  calls = [];
  answers = [];
  reads = [];
  running = null;
  status = 'none';
  rows = [];
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  open();
});
afterEach(async () => {
  reactions.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});
afterAll(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('seen', () => {
  it('is set once, also after a restart', async () => {
    reactions.seen(M1);
    reactions.seen(M1);
    await reactions.idle();
    open().seen(M1);
    await reactions.idle();
    expect(calls).toEqual(['msg:C1:1.2 seen']);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('never comes after started', async () => {
    reactions.startsWhen(M1, AGENT);
    await reactions.idle();
    running = 'agent-pan-1';
    await tick();
    reactions.seen(M1);
    await reactions.idle();
    expect(calls).toEqual(['msg:C1:1.2 started']);
  });

  it('tells the same event id in two places apart', async () => {
    reactions.seen({ ...M1, place: 'a' });
    reactions.seen({ ...M1, place: 'b' });
    await reactions.idle();
    expect(calls).toHaveLength(2);
  });

  it('marks no click on a button, and nothing at a service without a port', async () => {
    reactions.seen({ ...M1, eventId: 'act:1' });
    reactions.seen({ ...M1, provider: 'jira' });
    reactions.startsWhen({ ...M1, provider: 'jira' }, AGENT);
    reactions.startFailed({ ...M1, provider: 'jira' });
    await reactions.idle();
    expect(calls).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('a message in a transcript', () => {
  const sent = buildTrackerTextEnvelope({ source: 'slack', kind: 'message', text: 'When is it ready?' });
  const marker = markerOf(sent)!;
  const at = '2027-01-01T00:00:00.000Z';
  const line = (record: object): string => `${JSON.stringify({ timestamp: at, sessionId: 's1', ...record })}\n`;

  it('finds the nonce of the envelope', () => {
    expect(marker).toMatch(/^[0-9a-f]{16}$/);
    expect(markerOf('no envelope')).toBeNull();
  });

  it.each([['conversation', 'otter'], ['agent', 'agent-pan-1']] as const)('starts when the model gets it, through the reader of %ss', async (to, name) => {
    transcript.path = join(dir, `${to}.jsonl`);
    if (to === 'conversation') createConversation({ name, tmuxSession: `conv-${name}`, cwd: dir, title: name, model: 'claude-sonnet-5' });
    await writeFile(transcript.path, [
      line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'do the long thing' } }),
      line({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'On it.' }] } }),
      line({ type: 'queue-operation', operation: 'enqueue', content: sent }),
    ].join(''));
    open('real').startsWhen(M1, { kind: 'message', to, name, marker });
    await reactions.idle();
    await tick();
    expect(calls).toEqual([]);

    await appendFile(transcript.path, line({ type: 'attachment', uuid: 'q1', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: sent } }));
    open('real');
    await tick();
    open('real');
    await tick();
    expect(calls).toEqual(['msg:C1:1.2 started']);
  });
});

describe('the signs', () => {
  it.each(['none', 'waiting', 'sending'] as const)('a turn that is %s is not there yet', async (is) => {
    reactions.startsWhen(M1, TURN);
    await reactions.idle();
    status = is;
    await tick();
    expect(calls).toEqual([]);
    expect(await signOf()).toEqual(TURN);
  });

  it.each(['running', 'answered'] as const)('a turn that is %s has started', async (is) => {
    reactions.startsWhen(M1, TURN);
    await reactions.idle();
    status = is;
    await tick();
    await tick();
    expect(calls).toEqual(['msg:C1:1.2 started']);
    expect(await signOf()).toBeNull();
  });

  it.each([null, 'cancelled', 'failed', 'unknown'] as const)('a turn that is %s never starts', async (is) => {
    reactions.startsWhen(M1, TURN);
    await reactions.idle();
    status = is;
    await tick();
    expect(await signOf()).toBeNull();
    status = 'running';
    await tick();
    expect(calls).toEqual([]);
  });

  it('an agent that does not run within 30 minutes never starts it', async () => {
    reactions.startsWhen(M1, AGENT);
    await reactions.idle();
    later(29 * MINUTE);
    await tick();
    expect(await signOf()).toEqual(AGENT);
    later(MINUTE);
    running = 'agent-pan-1';
    await tick();
    expect(await signOf()).toBeNull();
    await tick();
    expect(calls).toEqual([]);
  });

  it('a start that failed takes the sign away', async () => {
    reactions.startsWhen(M1, AGENT);
    reactions.startFailed(M1);
    await reactions.idle();
    running = 'agent-pan-1';
    await tick();
    expect(await signOf()).toBeNull();
    expect(calls).toEqual([]);
  });

  it('the first sign counts', async () => {
    reactions.startsWhen(M1, AGENT);
    reactions.startsWhen(M1, TURN);
    await reactions.idle();
    expect(await signOf()).toEqual(AGENT);
  });

  it('reads nothing without a sign, and a conversation once for two messages', async () => {
    reactions.seen(M1);
    await reactions.idle();
    await tick();
    expect(reads).toEqual([]);
    reactions.startsWhen(M1, inConversation());
    reactions.startsWhen({ ...M1, eventId: 'msg:C1:1.3' }, inConversation('otter', 'fedcba9876543210'));
    await reactions.idle();
    rows = [{ role: 'assistant', text: `I saw ${MARKER}` }, { role: 'user', text: 'nonce=fedcba9876543210 ' }];
    await tick();
    expect(reads).toEqual(['conversation otter']);
    expect(calls).toEqual(['msg:C1:1.2 seen', 'msg:C1:1.3 started']);
  });

  it('looks every 10 seconds for 10 minutes, then once a minute, and for a day at most', async () => {
    reactions.startsWhen(M1, inConversation());
    await reactions.idle();
    reactions.start();
    const ticks = async (count: number): Promise<number> => {
      reads = [];
      for (let n = 0; n < count; n += 1) {
        await vi.advanceTimersByTimeAsync(REACTIONS_TICK_MS);
        await tick();
      }
      return reads.length;
    };
    // `tick` is called once more after each tick of the timer, so an eager look is counted up to twice.
    expect(await ticks(6)).toBeGreaterThanOrEqual(6);
    later(10 * MINUTE);
    expect(await ticks(12)).toBe(2);
    later(24 * 60 * MINUTE);
    expect(await ticks(1)).toBe(0);
    expect(await signOf()).toBeNull();
    reactions.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a read that fails means not yet, and holds no other message up', async () => {
    open({ ...looks, messagesOf: async () => Promise.reject(new Error('no transcript')) });
    reactions.startsWhen(M1, inConversation());
    reactions.startsWhen({ ...M1, eventId: 'msg:C1:1.3' }, AGENT);
    await reactions.idle();
    running = 'agent-pan-1';
    await tick();
    expect(calls).toEqual(['msg:C1:1.3 started']);
    expect(await signOf()).toEqual(inConversation());
  });

  it('a service that never answers gets each step once, and holds no other message up', async () => {
    answers = [() => new Promise(() => undefined)];
    reactions.startsWhen(M1, AGENT);
    reactions.startsWhen({ ...M1, eventId: 'msg:C1:1.3' }, AGENT);
    await reactions.idle();
    running = 'agent-pan-1';
    await reactions.tick();
    await eventually(() => expect(calls).toHaveLength(2));
    await reactions.tick();
    await reactions.tick();
    expect(calls).toEqual(['msg:C1:1.2 started', 'msg:C1:1.3 started']);
  });
});

describe('a failure', () => {
  it('is one line without the words of the service, and there is no second try', async () => {
    answers = [() => Promise.reject(new Error('secret words'))];
    expect(reactions.seen(M1)).toBeUndefined();
    expect(calls).toEqual([]);
    await reactions.idle();
    reactions.seen(M1);
    await reactions.idle();
    expect(calls).toHaveLength(1);
    expect(warn.mock.calls).toEqual([['[chat-reactions] slack msg:C1:1.2 seen failed']]);
  });

  it('a file that cannot be written means no reaction', async () => {
    await symlink(join(dir, 'nowhere', 'else'), join(dir, 'integrations'));
    for (const call of [() => reactions.seen(M1), () => reactions.seen(M1), () => reactions.startFailed(M1)]) {
      expect(call()).toBeUndefined();
      await reactions.idle();
    }
    expect(calls).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await reactions.rightMissingSince('slack', 'T1')).toBeNull();
  });

  it('a corrupt file is moved aside', async () => {
    await mkdir(dirname(path));
    await writeFile(path, 'x');
    reactions.seen(M1);
    await reactions.idle();
    expect(calls).toHaveLength(1);
    expect((await readdir(dirname(path))).filter((name) => name.includes('.corrupt-'))).toHaveLength(1);
  });
});

describe('a missing right', () => {
  const missing = () => Promise.reject(new ReactionRightMissing());

  it('keeps the first time until a reaction works, and logs nothing', async () => {
    const first = Date.now();
    answers = [missing, missing];
    reactions.seen(M1);
    await reactions.idle();
    later(MINUTE);
    reactions.seen({ ...M1, eventId: 'msg:C1:1.3' });
    await reactions.idle();
    expect(await open().rightMissingSince('slack', 'T1')).toBe(first);
    expect(await reactions.rightMissingSince('slack', 'T2')).toBeNull();
    reactions.seen({ ...M1, eventId: 'msg:C1:1.4' });
    await reactions.idle();
    expect(await reactions.rightMissingSince('slack', 'T1')).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('ends after 10 days, and so do the records', async () => {
    answers = [missing];
    reactions.seen(M1);
    await reactions.idle();
    later(REACTIONS_KEEP_MS + 1);
    reactions.seen({ ...M1, installationId: 'T2' });
    await reactions.idle();
    expect(Object.keys((await stored()).messages)).toEqual(['slack|T2||msg:C1:1.2']);
    expect(await reactions.rightMissingSince('slack', 'T1')).toBeNull();
  });
});
