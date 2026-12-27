/**
 * PAN-7429 WI-2: the Codex host's `continue-after-sign-in` op starts one empty
 * turn for a run of messages that failed on an expired sign-in.
 */
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../runtimes/codex.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../runtimes/codex.js')>();
  return { ...actual, waitForCodexRollout: vi.fn(async () => null) };
});

import { CodexAppServerHost } from '../app-server-host.js';
import { CodexAppServerManager } from '../app-server-manager.js';
import { createFakeAppServer, type FakeAppServer } from './fake-app-server.js';

const event = (payload: Record<string, unknown>, timestamp = '2026-12-23T20:44:00.000Z') =>
  `${JSON.stringify({ timestamp, type: 'event_msg', payload })}\n`;
const failedTurn = (turnId: string, text: string, extra = '') => [
  event({ type: 'task_started', turn_id: turnId }),
  event({ type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } }),
  extra,
  event({ type: 'task_complete', turn_id: turnId, error: { message: 'Please sign in again.', codex_error_info: 'unauthorized' } }),
].join('');
const TOOL_CALL = `${JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call' } })}\n`;

let home: string;
let rollout: string;
let fake: FakeAppServer;
let manager: CodexAppServerManager;
let rejectTurn: string | null;
let rejectResume: string | null;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-codex-sign-in-'));
  rollout = join(home, 'rollout.jsonl');
  rejectTurn = null;
  rejectResume = null;
  fake = createFakeAppServer((message, server) => {
    const { id, method } = message;
    if (method === 'initialize') server.send({ id, result: {} });
    if (method === 'thread/start' || method === 'thread/resume') {
      server.send(method === 'thread/resume' && rejectResume
        ? { id, error: { message: rejectResume } }
        : { id, result: { thread: { id: 'thread-1', path: rollout } } });
    }
    if (method === 'turn/start') {
      server.send(rejectTurn ? { id, error: { message: rejectTurn } } : { id, result: { turn: { id: 'turn-new' } } });
    }
  });
  manager = new CodexAppServerManager({ cwd: home, readVersion: async () => '0.180.0', spawnProcess: () => fake.child });
  await manager.start();
});

afterEach(async () => {
  manager.stop();
  await rm(home, { recursive: true, force: true });
});

function host(options: { resumeThreadId?: string; model?: string } = { resumeThreadId: 'thread-1', model: 'gpt-test' }): CodexAppServerHost {
  return new CodexAppServerHost({ agentId: 'conv-sign-in', cwd: home, overdeckHome: home, manager, effort: 'high', recordActivity: () => true, ...options });
}

const op = (failedTurnId: string, extra: Record<string, unknown> = {}) => ({ op: 'continue-after-sign-in', failedTurnId, ...extra });
const frames = (method: string) => fake.messages.filter((message) => message.method === method);

describe('Codex host continue-after-sign-in op (PAN-7429)', () => {
  it('starts one turn with empty input and the trigger', async () => {
    await writeFile(rollout, failedTurn('t1', 'first message') + failedTurn('t2', 'second message'));
    expect(await host().handleOp(op('t2'))).toEqual({ status: 200, body: { ok: true } });
    expect(frames('turn/start').map((frame) => frame.params)).toEqual([
      { threadId: 'thread-1', input: [], turnTrigger: 'overdeck_sign_in_resume', effort: 'high' },
    ]);
    expect(JSON.stringify(fake.messages)).not.toMatch(/first message|second message/);
    const events = (await readFile(join(home, 'agents', 'conv-sign-in', 'appserver-events.jsonl'), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toContainEqual(expect.objectContaining({ type: 'op/continue-after-sign-in', failedTurnId: 't2', turnId: 'turn-new' }));
  });

  it('refuses a second call for the same failed turn', async () => {
    await writeFile(rollout, failedTurn('t1', 'hello'));
    const target = host();
    expect((await target.handleOp(op('t1'))).status).toBe(200);
    expect(await target.handleOp(op('t1', { confirmed: true }))).toMatchObject({ status: 409, body: { code: 'already-continued' } });
    expect(frames('turn/start')).toHaveLength(1);
  });

  it('accepts one of two calls at the same time', async () => {
    await writeFile(rollout, failedTurn('t1', 'hello'));
    const target = host();
    const results = await Promise.all([target.handleOp(op('t1')), target.handleOp(op('t1', { confirmed: true }))]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(results.find((result) => result.status === 409)?.body.code).toBe('already-continued');
    expect(frames('turn/start')).toHaveLength(1);
  });

  it('refuses while a turn is active', async () => {
    await writeFile(rollout, failedTurn('t1', 'hello'));
    await manager.resumeThread('thread-1', { model: 'gpt-test' });
    const running = new Promise((resolve) => manager.once('notification', resolve));
    fake.send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-live' } } });
    await running;
    // The rollout path comes from the host's own resume, which this loaded thread skips.
    const target = host();
    Object.assign(target, { ownerRolloutPath: rollout });
    expect(await target.handleOp(op('t1'))).toMatchObject({ status: 409, body: { code: 'turn-active' } });
    expect(frames('turn/start')).toEqual([]);
  });

  it('refuses when a newer turn exists', async () => {
    await writeFile(rollout, failedTurn('t1', 'hello'));
    const target = host();
    await appendFile(rollout, failedTurn('t2', 'again'));
    expect(await target.handleOp(op('t1'))).toMatchObject({ status: 409, body: { code: 'turn-changed' } });
    await appendFile(rollout, event({ type: 'task_started', turn_id: 't3' }) + event({ type: 'task_complete', turn_id: 't3' }));
    expect(await target.handleOp(op('t2'))).toMatchObject({ status: 409, body: { code: 'turn-changed' } });
    expect(frames('turn/start')).toEqual([]);
  });

  it('refuses begun work until it is confirmed', async () => {
    await writeFile(rollout, failedTurn('t1', 'hello', TOOL_CALL));
    const target = host();
    expect(await target.handleOp(op('t1'))).toMatchObject({ status: 409, body: { code: 'work-may-have-begun' } });
    expect(frames('turn/start')).toEqual([]);
    expect((await target.handleOp(op('t1', { confirmed: true }))).status).toBe(200);
    expect(frames('turn/start')).toHaveLength(1);
  });

  it('opens a saved thread strictly and never starts a new one', async () => {
    await writeFile(rollout, failedTurn('t1', 'hello'));
    rejectResume = 'thread not found';
    expect(await host().handleOp(op('t1'))).toMatchObject({ status: 409, body: { code: 'no-thread' } });
    expect(frames('thread/resume')).toHaveLength(1);
    expect(frames('thread/start')).toEqual([]);
    expect(frames('turn/start')).toEqual([]);
  });

  it('refuses without a thread and a resume target, and sends no thread/start', async () => {
    await writeFile(rollout, failedTurn('t1', 'hello'));
    expect(await host({ model: 'gpt-test' }).handleOp(op('t1'))).toMatchObject({ status: 409, body: { code: 'no-thread' } });
    expect(await host({ resumeThreadId: 'thread-1' }).handleOp(op('t1'))).toMatchObject({ status: 409, body: { code: 'no-thread' } });
    expect(frames('thread/start')).toEqual([]);
    expect(frames('thread/resume')).toEqual([]);
  });

  it('opens the thread with the model of the request and keeps the turn on the thread model', async () => {
    await writeFile(rollout, failedTurn('t1', 'hello'));
    expect((await host({ resumeThreadId: 'thread-1' }).handleOp(op('t1', { model: 'gpt-row' }))).status).toBe(200);
    expect(frames('thread/resume')[0]?.params).toMatchObject({ model: 'gpt-row' });
    expect(frames('turn/start')[0]?.params).not.toHaveProperty('model');
  });

  it('releases the claim when Codex rejects the turn', async () => {
    await writeFile(rollout, failedTurn('t1', 'hello'));
    const target = host();
    rejectTurn = 'EmptyInput';
    expect(await target.handleOp(op('t1'))).toMatchObject({ status: 500, body: { error: expect.stringContaining('EmptyInput') } });
    rejectTurn = null;
    expect((await target.handleOp(op('t1'))).status).toBe(200);
  });

  it('answers 400 without a failedTurnId', async () => {
    expect((await host().handleOp({ op: 'continue-after-sign-in' })).status).toBe(400);
  });
});
