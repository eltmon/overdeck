import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCodexSignInRun } from '../codex-sign-in-run.js';

const AUTH_ERROR = {
  message: 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
  codex_error_info: 'unauthorized',
};

type Entry = { type: string; timestamp?: string; payload?: Record<string, unknown> };

const event = (type: string, extra: Record<string, unknown> = {}): Entry => ({ type: 'event_msg', payload: { type, ...extra } });
const item = (type: string, extra: Record<string, unknown> = {}): Entry => ({ type: 'response_item', payload: { type, ...extra } });
const started = (turnId: string): Entry => event('task_started', { turn_id: turnId });
const completed = (turnId: string, at: string, error?: unknown): Entry => ({
  ...event('task_complete', { turn_id: turnId, last_agent_message: null, ...(error ? { error } : {}) }),
  timestamp: at,
});
const userMessage = (text: string): Entry[] => [
  item('message', { role: 'user', content: [{ type: 'input_text', text }] }),
  event('item_completed', { item: { type: 'UserMessage', content: [{ type: 'text', text }] } }),
];
const settings = event('thread_settings_applied');

/** The records Codex 0.180 writes for a turn that dies on the sign-in, plus `extra` before its end. */
function failedTurn(turnId: string, at: string, extra: Entry[] = [], error: unknown = AUTH_ERROR): Entry[] {
  return [
    started(turnId),
    item('additional_tools', { role: 'developer' }),
    item('message', { role: 'developer', content: [] }),
    item('message', { role: 'user', content: [{ type: 'input_text', text: '<environment_context>' }] }),
    { type: 'world_state', payload: {} },
    { type: 'turn_context', payload: { turn_id: turnId } },
    settings,
    ...userMessage(`message of ${turnId}`),
    event('token_count', { rate_limits: { rate_limit_reached_type: null } }),
    item('configuration_update'),
    ...extra,
    completed(turnId, at, error),
    settings,
  ];
}

const answeredTurn = (turnId: string): Entry[] => [
  started(turnId),
  ...userMessage('answered'),
  item('message', { role: 'assistant', content: [] }),
  completed(turnId, '2026-12-23T15:00:00.000Z'),
];

const FIRST = '2026-12-23T15:42:31.000Z';
const SECOND = '2026-12-23T15:44:00.000Z';

describe('readCodexSignInRun (PAN-7429)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'codex-sign-in-run-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function read(entries: Entry[]) {
    const file = join(dir, 'rollout.jsonl');
    await writeFile(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    return readCodexSignInRun(file);
  }

  it('returns both messages of two failed turns', async () => {
    expect(await read([{ type: 'session_meta', payload: {} }, ...failedTurn('t1', FIRST), ...failedTurn('t2', SECOND)])).toEqual({
      failedTurnId: 't2', failedAt: SECOND, messageCount: 2, workMayHaveBegun: false,
    });
  });

  it('counts the legacy user_message form', async () => {
    const turn = [started('t1'), event('user_message', { message: 'old form' }), completed('t1', FIRST, AUTH_ERROR)];
    expect(await read(turn)).toMatchObject({ messageCount: 1, workMayHaveBegun: false });
  });

  it('stops at the last answered turn', async () => {
    expect(await read([...answeredTurn('t0'), ...failedTurn('t1', FIRST), ...failedTurn('t2', SECOND)]))
      .toMatchObject({ failedTurnId: 't2', messageCount: 2, workMayHaveBegun: false });
  });

  it.each([
    ['a tool call', item('custom_tool_call', { name: 'exec' })],
    ['an assistant message', item('message', { role: 'assistant', content: [] })],
    ['an assistant item', event('item_completed', { item: { type: 'AgentMessage', content: [] } })],
  ])('reports work for %s before the failure', async (_name, record) => {
    expect(await read(failedTurn('t1', FIRST, [record]))).toMatchObject({ messageCount: 1, workMayHaveBegun: true });
  });

  it('reports work for a tool call in the older of two failed turns', async () => {
    expect(await read([...failedTurn('t1', FIRST, [item('function_call')]), ...failedTurn('t2', SECOND)]))
      .toMatchObject({ failedTurnId: 't2', messageCount: 2, workMayHaveBegun: true });
  });

  it.each([
    ['record type', { type: 'something_new', payload: {} }],
    ['event', event('something_new')],
    ['response item', item('something_new')],
  ])('reports work for an unknown record: %s', async (_name, record) => {
    expect(await read(failedTurn('t1', FIRST, [record]))).toMatchObject({ workMayHaveBegun: true });
  });

  it('reaches the start of a 200 KB first turn', async () => {
    const big = item('message', { role: 'developer', content: 'x'.repeat(200 * 1024) });
    expect(await read([{ type: 'session_meta', payload: {} }, ...failedTurn('t1', FIRST, [big])]))
      .toEqual({ failedTurnId: 't1', failedAt: FIRST, messageCount: 1, workMayHaveBegun: false });
  });

  it('keeps reading when the first step begins between two failed turns', async () => {
    const newest = (size: number) => failedTurn('t2', SECOND, [item('message', { role: 'developer', content: 'x'.repeat(size) })]);
    const bytes = (entries: Entry[]) => entries.reduce((sum, entry) => sum + JSON.stringify(entry).length + 1, 0);
    // The 128 KiB step then starts inside the older turn's task_complete line and sees only the record after it.
    const size = 128 * 1024 - bytes([settings]) - 20 - bytes(newest(0));
    expect(await read([...failedTurn('t1', FIRST, [item('function_call')]), ...newest(size)]))
      .toMatchObject({ failedTurnId: 't2', messageCount: 2, workMayHaveBegun: true });
  });

  it('reports work and a null count when the start is beyond 4 MiB', async () => {
    const chunk = item('message', { role: 'developer', content: 'x'.repeat(512 * 1024) });
    expect(await read(failedTurn('t1', FIRST, Array.from({ length: 9 }, () => chunk))))
      .toEqual({ failedTurnId: 't1', failedAt: FIRST, messageCount: null, workMayHaveBegun: true });
  });

  it('counts a failed continuation as part of the run', async () => {
    const continuation = [started('t2'), { type: 'turn_context', payload: {} }, completed('t2', SECOND, AUTH_ERROR)];
    expect(await read([...failedTurn('t1', FIRST), ...continuation]))
      .toEqual({ failedTurnId: 't2', failedAt: SECOND, messageCount: 1, workMayHaveBegun: false });
  });

  it.each<[string, Entry[]]>([
    ['a running turn', [...failedTurn('t1', FIRST), started('t2'), ...userMessage('again')]],
    ['an answered turn', [...failedTurn('t1', FIRST), ...answeredTurn('t2')]],
    ['an aborted turn', [...failedTurn('t1', FIRST), started('t2'), event('turn_aborted', { turn_id: 't2' })]],
    ['a usage limit', failedTurn('t1', FIRST, [], { message: 'limit', codex_error_info: 'usage_limit_exceeded' })],
    ['a usage limit known only from token_count', failedTurn('t1', FIRST, [event('token_count', { rate_limits: { rate_limit_reached_type: 'workspace_owner_usage_limit_reached' } })])],
    ['a full context', failedTurn('t1', FIRST, [], { message: 'full', codex_error_info: 'context_window_exceeded' })],
    ['an empty rollout', []],
  ])('returns null for %s', async (_name, entries) => {
    expect(await read(entries)).toBeNull();
  });

  it('refuses a path that is not a regular file', async () => {
    await expect(readCodexSignInRun(dir)).rejects.toThrow('not a regular file');
  });
});
