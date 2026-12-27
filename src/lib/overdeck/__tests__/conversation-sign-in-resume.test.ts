/**
 * PAN-7429 WI-3: after a Codex sign-in, Overdeck continues conversations whose
 * newest turns failed on the old one. The acceptance test runs the real door,
 * host and manager on a fake `codex app-server` that writes a rollout.
 */
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const liveness = vi.hoisted(() => ({ alive: true }));
vi.mock('../conversation-liveness.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../conversation-liveness.js')>(),
  conversationHarnessAlive: async () => liveness.alive,
}));

import type { HostOpOutcome } from '../../codex/app-server-client.js';
import { CodexAppServerHost } from '../../codex/app-server-host.js';
import { CodexAppServerManager } from '../../codex/app-server-manager.js';
import { createFakeAppServer, type FakeAppServer } from '../../codex/__tests__/fake-app-server.js';
import { tryLockRewind, unlockRewind } from '../../conversations/rewind-lock.js';
import { createConversation, getConversationByName, markConversationActive, markConversationEnded } from '../conversations.js';
import { handleConversationResume } from '../conversation-runtime.js';
import { closeOverdeckDatabase } from '../infra.js';
import { decodeDoorResponse } from '../scheduled-message-delivery.js';
import {
  resumeAfterSignIn,
  SIGN_IN_WATCH_MS,
  startSignInResumeWatch,
  stopSignInResumeWatch,
  tickSignInResume,
  type SignInResumeDeps,
} from '../conversation-sign-in-resume.js';

const SESSION = 'conv-codex-a';
const THREAD = '01a2a4a4-219b-7a03-b881-c5273fc5cbed';
const HOUR = 3_600_000;

let home: string;
let authPath: string;
let rollout: string;
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-7429-'));
  saved = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME, OVERDECK_DISABLE_DEACON: process.env.OVERDECK_DISABLE_DEACON };
  process.env.HOME = home;
  process.env.OVERDECK_HOME = home;
  delete process.env.OVERDECK_DISABLE_DEACON;
  closeOverdeckDatabase();
  authPath = join(home, 'auth.json');
  rollout = await seedConversation('codex-a', SESSION);
});

afterEach(async () => {
  stopSignInResumeWatch();
  closeOverdeckDatabase();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});

/** An active Codex conversation with an empty rollout; returns the rollout's path. */
async function seedConversation(name: string, session: string): Promise<string> {
  const sessions = join(home, 'agents', session, 'codex-home', 'sessions', '2026', '12', '23');
  await mkdir(sessions, { recursive: true });
  await writeFile(join(home, 'agents', session, 'codex-thread-id'), THREAD);
  createConversation({ name, tmuxSession: session, cwd: home, harness: 'codex', model: 'gpt-test' });
  markConversationActive(name);
  const path = join(sessions, `rollout-2026-12-23T15-42-29-${THREAD}.jsonl`);
  await writeFile(path, '');
  return path;
}

const line = (payload: Record<string, unknown>, at = Date.now(), type = 'event_msg') =>
  `${JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload })}\n`;
const AUTH_ERROR = { message: 'Please log out and sign in again.', codex_error_info: 'unauthorized' };
const failedTurn = (turnId: string, at: number, options: { text?: string; toolCall?: boolean } = {}) => [
  line({ type: 'task_started', turn_id: turnId }, at),
  options.text === undefined ? '' : line({ type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: options.text }] } }, at),
  options.toolCall ? line({ type: 'custom_tool_call' }, at, 'response_item') : '',
  line({ type: 'task_complete', turn_id: turnId, error: AUTH_ERROR }, at),
].join('');

async function signIn(at: number, content = JSON.stringify({ OPENAI_API_KEY: 'test-key' })): Promise<void> {
  await writeFile(authPath, content);
  await utimes(authPath, new Date(at), new Date(at));
}

const conversation = () => getConversationByName('codex-a')!;

type HostOp = NonNullable<SignInResumeDeps['postHostOp']>;
const answer = (status: number, body: Record<string, unknown> = {}): HostOpOutcome => ({ ok: true, response: { status, body } });
function hostDeps(outcome: HostOpOutcome = answer(200, { ok: true })): SignInResumeDeps & { postHostOp: ReturnType<typeof vi.fn<HostOp>> } {
  return { authPath, isFrozen: () => false, log: () => {}, postHostOp: vi.fn<HostOp>(async () => outcome) };
}

async function press(deps: SignInResumeDeps, confirmed = true) {
  return decodeDoorResponse(await resumeAfterSignIn(conversation(), { confirmed }, deps));
}

describe('continue after a sign-in, end to end (PAN-7429)', () => {
  let manager: CodexAppServerManager;
  let host: CodexAppServerHost;
  let fake: FakeAppServer;

  beforeEach(async () => {
    let turns = 0;
    fake = createFakeAppServer((message, server) => {
      const { id, method } = message;
      const params = (message.params ?? {}) as { input?: Array<{ text: string }>; turnTrigger?: string };
      if (method === 'initialize') server.send({ id, result: {} });
      if (method === 'thread/start') server.send({ id, result: { thread: { id: THREAD, path: rollout } } });
      if (method !== 'turn/start') return;
      const turnId = `turn-${++turns}`;
      const text = params.input?.[0]?.text;
      const records = text === undefined
        ? line({ type: 'task_started', turn_id: turnId, turn_attribution: { turn_trigger: params.turnTrigger } })
          + line({ type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'Both answers.' }] } })
          + line({ type: 'task_complete', turn_id: turnId })
        : failedTurn(turnId, Date.now(), { text });
      void appendFile(rollout, records).then(() => {
        server.send({ method: 'turn/started', params: { threadId: THREAD, turn: { id: turnId } } });
        server.send({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: turnId, status: text === undefined ? 'completed' : 'failed' } } });
        server.send({ id, result: { turn: { id: turnId } } });
      });
    });
    manager = new CodexAppServerManager({ cwd: home, readVersion: async () => '0.180.0', spawnProcess: () => fake.child });
    host = new CodexAppServerHost({
      agentId: SESSION, cwd: home, overdeckHome: home, manager, model: 'gpt-test', effort: 'high',
      promptMemory: async ({ prompt }) => ({ text: prompt, contextChars: 0 }), recordActivity: () => true,
    });
    await host.start();
  });

  afterEach(async () => { await host.stop(); });

  it('answers two failed messages after a sign-in and sends no text twice', async () => {
    await signIn(Date.now() - HOUR);
    expect((await host.handleOp({ op: 'message', content: 'first question' })).status).toBe(200);
    expect((await host.handleOp({ op: 'message', content: 'second question' })).status).toBe(200);

    const onSignIn = vi.fn();
    const deps: SignInResumeDeps = { authPath, isFrozen: () => false, log: () => {}, onSignIn };
    await tickSignInResume(deps);
    const turnStarts = () => fake.messages.filter((message) => message.method === 'turn/start').map((message) => JSON.stringify(message.params));
    expect(turnStarts()).toHaveLength(2);

    onSignIn.mockClear();
    await signIn(Date.now() + 1_000);
    await tickSignInResume(deps);
    await tickSignInResume(deps);
    expect(await press(deps)).toMatchObject({ status: 409, body: { code: 'nothing-to-continue' } });

    expect(turnStarts().filter((params) => params.includes('first question'))).toHaveLength(1);
    expect(turnStarts().filter((params) => params.includes('second question'))).toHaveLength(1);
    expect(turnStarts().filter((params) => params.includes('"input":[]'))).toHaveLength(1);
    expect(turnStarts()).toHaveLength(3);
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });
});

describe('tickSignInResume', () => {
  it('asks the host to continue the newest failed turn, without a confirmation', async () => {
    await writeFile(rollout, failedTurn('t1', Date.now() - 60_000, { text: 'hello' }));
    await signIn(Date.now());
    const deps = hostDeps();
    await tickSignInResume(deps);
    expect(deps.postHostOp.mock.calls).toEqual([[SESSION, { op: 'continue-after-sign-in', failedTurnId: 't1', confirmed: false, model: 'gpt-test' }]]);
  });

  it('leaves begun work alone', async () => {
    await writeFile(rollout, failedTurn('t1', Date.now() - 60_000, { text: 'hello', toolCall: true }));
    await signIn(Date.now());
    const deps = hostDeps();
    await tickSignInResume(deps);
    expect(deps.postHostOp).not.toHaveBeenCalled();
  });

  it('leaves a failure older than 24 hours alone', async () => {
    await writeFile(rollout, failedTurn('t1', Date.now() - 25 * HOUR, { text: 'hello' }));
    await signIn(Date.now());
    const deps = hostDeps();
    await tickSignInResume(deps);
    expect(deps.postHostOp).not.toHaveBeenCalled();
    // The button still works for it.
    expect((await press(deps)).status).toBe(200);
  });

  it('does not repeat a failed continuation until auth.json changes again', async () => {
    const start = Date.now();
    await writeFile(rollout, failedTurn('t1', start - 60_000, { text: 'hello' }));
    await signIn(start - 30_000);
    const deps = hostDeps();
    deps.postHostOp.mockImplementation(async () => {
      await appendFile(rollout, failedTurn('t2', start - 10_000));
      return answer(200, { ok: true });
    });
    await tickSignInResume(deps);
    await tickSignInResume(deps);
    // A restarted dashboard handles the same write again; the failure is newer than it.
    stopSignInResumeWatch();
    await tickSignInResume(deps);
    expect(deps.postHostOp).toHaveBeenCalledTimes(1);

    await signIn(start);
    await tickSignInResume(deps);
    expect(deps.postHostOp).toHaveBeenCalledTimes(2);
    expect(deps.postHostOp.mock.lastCall?.[1]).toMatchObject({ failedTurnId: 't2' });
  });

  it('waits while the Deacon is frozen', async () => {
    await writeFile(rollout, failedTurn('t1', Date.now() - 60_000, { text: 'hello' }));
    await signIn(Date.now());
    const onSignIn = vi.fn();
    const deps = { ...hostDeps(), onSignIn };
    await tickSignInResume({ ...deps, isFrozen: () => true });
    expect(deps.postHostOp).not.toHaveBeenCalled();
    expect(onSignIn).not.toHaveBeenCalled();
    await tickSignInResume(deps);
    await tickSignInResume(deps);
    expect(deps.postHostOp).toHaveBeenCalledTimes(1);
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  it('waits until auth.json holds a valid sign-in', async () => {
    await writeFile(rollout, failedTurn('t1', Date.now() - 60_000, { text: 'hello' }));
    const deps = hostDeps();
    await tickSignInResume(deps); // No file.
    const at = Date.now();
    await signIn(at, '{"tokens":');
    await tickSignInResume(deps);
    expect(deps.postHostOp).not.toHaveBeenCalled();
    await signIn(at);
    await tickSignInResume(deps);
    expect(deps.postHostOp).toHaveBeenCalledTimes(1);
  });

  it('goes on to the next conversation when one fails', async () => {
    await writeFile(rollout, failedTurn('t1', Date.now() - 60_000, { text: 'hello' }));
    await writeFile(await seedConversation('codex-b', 'conv-codex-b'), failedTurn('t9', Date.now() - 60_000, { text: 'hello' }));
    await signIn(Date.now());
    const log = vi.fn();
    const deps = { ...hostDeps(), log };
    deps.postHostOp.mockRejectedValueOnce(new Error('socket broke'));
    await tickSignInResume(deps);
    expect(deps.postHostOp.mock.calls.map(([id]) => id).sort()).toEqual([SESSION, 'conv-codex-b']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('socket broke'));
  });
});

describe('startSignInResumeWatch', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { stopSignInResumeWatch(); vi.useRealTimers(); });

  it('ticks at once, then every interval, and skips an overlapping tick', async () => {
    let finish = () => {};
    const tick = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    expect(startSignInResumeWatch({ tick })).toBe(true);
    expect(startSignInResumeWatch({ tick })).toBe(false);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SIGN_IN_WATCH_MS);
    expect(tick).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(SIGN_IN_WATCH_MS);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('does nothing in a peer dashboard', async () => {
    process.env.OVERDECK_DISABLE_DEACON = '1';
    const tick = vi.fn(async () => {});
    expect(startSignInResumeWatch({ tick })).toBe(false);
    await vi.advanceTimersByTimeAsync(SIGN_IN_WATCH_MS * 3);
    expect(tick).not.toHaveBeenCalled();
  });
});

describe('resumeAfterSignIn answers', () => {
  const working = 'Codex is already working on it.';
  const unreachable = 'Overdeck could not continue. Send a message.';

  it.each<[string, HostOpOutcome, number, string, string]>([
    ['turn-active', answer(409, { code: 'turn-active' }), 409, 'turn-active', working],
    ['turn-changed', answer(409, { code: 'turn-changed' }), 409, 'turn-changed', working],
    ['already-continued', answer(409, { code: 'already-continued' }), 409, 'already-continued', working],
    ['work-may-have-begun', answer(409, { code: 'work-may-have-begun' }), 409, 'work-may-have-begun', 'The stopped turn may have done some work.'],
    ['an older host', answer(400, { error: 'unsupported app-server op' }), 409, 'session-too-old', 'This session is too old to continue. Send a message.'],
    ['no-thread', answer(409, { code: 'no-thread' }), 503, 'session-unreachable', unreachable],
    ['a host error', answer(500, { error: 'EmptyInput' }), 503, 'session-unreachable', unreachable],
    ['no token', { ok: false, reason: 'token-missing', message: '' }, 503, 'session-unreachable', unreachable],
    ['no socket', { ok: false, reason: 'unreachable', message: '' }, 503, 'session-unreachable', unreachable],
  ])('maps %s', async (_name, outcome, status, code, error) => {
    await writeFile(rollout, failedTurn('t1', Date.now() - 60_000, { text: 'hello' }));
    await signIn(Date.now());
    expect(await press(hostDeps(outcome))).toEqual({ status, body: { error, code } });
  });

  it('passes the confirmation on and answers ok', async () => {
    await writeFile(rollout, failedTurn('t1', Date.now() - 60_000, { text: 'hello', toolCall: true }));
    await signIn(Date.now());
    const deps = hostDeps();
    expect(await press(deps)).toEqual({ status: 200, body: { ok: true } });
    expect(deps.postHostOp.mock.calls[0]?.[1]).toMatchObject({ confirmed: true });
  });

  it('says that nothing waits when no turn failed', async () => {
    await signIn(Date.now());
    const deps = hostDeps();
    expect(await press(deps)).toEqual({ status: 409, body: { error: 'Nothing is waiting for the Codex sign-in.', code: 'nothing-to-continue' } });
    expect(deps.postHostOp).not.toHaveBeenCalled();
  });

  it('asks for a sign-in when auth.json is older than the failure or missing', async () => {
    await writeFile(rollout, failedTurn('t1', Date.now(), { text: 'hello' }));
    const deps = hostDeps();
    const body = { error: 'Sign in to Codex first.', code: 'sign-in-needed' };
    expect(await press(deps)).toEqual({ status: 409, body });
    await signIn(Date.now() - HOUR);
    expect(await press(deps)).toEqual({ status: 409, body });
    expect((await stat(authPath)).isFile()).toBe(true);
    expect(deps.postHostOp).not.toHaveBeenCalled();
  });

  it('refuses a rewinding and an ended conversation', async () => {
    await writeFile(rollout, failedTurn('t1', Date.now() - 60_000, { text: 'hello' }));
    await signIn(Date.now());
    const deps = hostDeps();
    tryLockRewind('codex-a');
    try {
      expect(await press(deps)).toMatchObject({ status: 409, body: { code: 'rewinding' } });
    } finally { unlockRewind('codex-a'); }
    markConversationEnded('codex-a');
    expect((await press(deps)).status).toBe(422);
    expect(deps.postHostOp).not.toHaveBeenCalled();
  });
});

describe('POST resume with afterSignIn', () => {
  const resume = async (body: Record<string, unknown>) =>
    decodeDoorResponse(await handleConversationResume('codex-a', body, { resolveSessionFile: async () => null }));

  it('answers with the sign-in door for a live session', async () => {
    expect(await resume({ afterSignIn: true })).toMatchObject({ status: 409, body: { code: 'nothing-to-continue' } });
    await writeFile(rollout, failedTurn('t1', Date.now(), { text: 'hello' }));
    expect(await resume({ afterSignIn: true })).toMatchObject({ status: 409, body: { code: 'sign-in-needed' } });
  });

  it('answers as before without the flag', async () => {
    expect(await resume({})).toMatchObject({ status: 200, body: { name: 'codex-a', reattached: true } });
  });
});
