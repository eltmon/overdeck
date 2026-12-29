import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { claudeProjectDir } from '../../runtimes/storage/claude-code.js';
import {
  CONNECTION_BREAK_CONTINUE_TEXT,
  MAX_CONNECTION_BREAK_TRIES,
  connectionBreakFromTail,
  isConnectionBreakCovered,
  readAgentConnectionBreak,
  readConnectionBreak,
  resetConnectionBreakCacheForTests,
} from '../connection-break.js';

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return { ...real, open: vi.fn(real.open) };
});

type Row = Record<string, unknown>;
const at = (second: number): string => new Date(Date.UTC(2026, 0, 2, 3, 4, second)).toISOString();
const lines = (...rows: Row[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join('');

const answer = (second: number, extra: Row = {}, message: Row = {}): Row => ({
  type: 'assistant', uuid: `answer-${second}`, timestamp: at(second), ...extra,
  message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'I am looking at the' }], ...message },
});
const failure = (second: number, extra: Row = {}, text = 'API Error: Connection lost mid-response. The response above may be incomplete.'): Row => ({
  type: 'assistant', uuid: `error-${second}`, timestamp: at(second), isApiErrorMessage: true, error: 'server_error', apiError: 'connection_failed', truncatedAfterOutput: true, ...extra,
  message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] },
});
const user = (second: number, content: unknown, extra: Row = {}): Row => ({ type: 'user', uuid: `user-${second}`, timestamp: at(second), message: { role: 'user', content }, ...extra });
const toolResult = (second: number): Row => user(second, [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }]);
const ours = (second: number): Row => user(second, CONNECTION_BREAK_CONTINUE_TEXT);

const breakOf = (text: string) => connectionBreakFromTail(text, false).found;

describe('connectionBreakFromTail', () => {
  it.each([
    ['a partial answer', answer(1)],
    ['a user record', user(1, 'Do it')],
    ['a tool call', answer(1, {}, { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] })],
  ])('finds the break after %s', (_name, before) => {
    expect(breakOf(lines(before, failure(2)))).toEqual({ key: 'error-2', at: at(2), tries: 0 });
  });

  it('finds a stream that stopped arriving and a server that was not reached', () => {
    expect(breakOf(lines(failure(2, { apiError: 'stream_idle_timeout' }, 'API Error: The response stopped arriving.')))?.key).toBe('error-2');
    expect(breakOf(lines(failure(2, { truncatedAfterOutput: undefined }, "API Error: Can't reach the API server")))?.key).toBe('error-2');
  });

  it('finds the older record, which has neither apiError nor uuid', () => {
    const recorded = readFileSync(new URL('../../../../tests/fixtures/claude-code-connection-lost.jsonl', import.meta.url), 'utf8');
    expect(breakOf(recorded)).toEqual({ key: '2026-09-17T02:04:38.521Z', at: '2026-09-17T02:04:38.521Z', tries: 0 });
  });

  it.each([
    ['a usage limit', failure(2, { apiError: 'usage_limit_reached', error: 'rate_limit' }, "You've hit your weekly limit")],
    ['a refused sign-in', failure(2, { apiError: 'stored_login_refused', error: 'invalid_request' }, 'This session belongs to another account')],
    ['a 500', failure(2, { apiError: undefined }, 'API Error: 500 Internal server error.')],
    ['a 529', failure(2, { apiError: undefined }, 'API Error: Overloaded')],
    ['an answer that quotes the error', answer(2, {}, { content: [{ type: 'text', text: 'API Error: Connection lost mid-response' }] })],
    ['a new user message', user(3, 'Go on')],
    ['a task notification', user(3, '<task-notification>done</task-notification>')],
  ])('finds nothing when the newest record is %s', (_name, newest) => {
    expect(breakOf(lines(failure(1), newest))).toBeNull();
  });

  it('skips sidechain records and other lines', () => {
    expect(breakOf(lines(answer(1), failure(2, { isSidechain: true })))).toBeNull();
    expect(breakOf(`${lines(failure(1), answer(2, { isSidechain: true }), { type: 'attachment' })}{"type":"assis`)?.key).toBe('error-1');
  });

  it('counts each of our messages, with or without output after it', () => {
    const text = lines(user(1, 'Do it'), failure(2), ours(3), answer(4), failure(5), ours(6), failure(7, { truncatedAfterOutput: undefined }));
    expect(breakOf(text)).toEqual({ key: 'error-7', at: at(7), tries: 2 });
  });

  it('knows our message inside a wrapper and as a block', () => {
    const wrapped = user(3, [{ type: 'text', text: `<note/>\n${CONNECTION_BREAK_CONTINUE_TEXT}\n` }]);
    expect(breakOf(lines(failure(2), wrapped, failure(5)))?.tries).toBe(1);
  });

  it.each([['a tool result', toolResult(4)], ['a message of somebody else', user(4, 'Go on')]])('starts a new count after %s', (_name, other) => {
    expect(breakOf(lines(failure(1), ours(2), other, failure(5)))?.tries).toBe(0);
  });

  it('asks for more text until the count is complete', () => {
    const cut = lines(answer(1), failure(2), ours(3), failure(4));
    expect(connectionBreakFromTail(cut, true)).toMatchObject({ complete: false });
    expect(connectionBreakFromTail(cut, false)).toMatchObject({ complete: true });
    expect(connectionBreakFromTail(lines({ type: 'mode' }), true)).toEqual({ found: null, waiting: false, complete: false });
    expect(connectionBreakFromTail(lines(answer(1), answer(2)), true)).toEqual({ found: null, waiting: false, complete: true });
  });

  it('says when our message still waits for its answer', () => {
    expect(connectionBreakFromTail(lines(failure(1), ours(2)), false)).toEqual({ found: null, waiting: true, complete: true });
    expect(connectionBreakFromTail(lines(failure(1), ours(2), answer(3)), false).waiting).toBe(false);
  });
});

describe('reading files', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'connection-break-'));
    resetConnectionBreakCacheForTests();
    vi.mocked(fsp.open).mockClear();
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('counts tries that lie far before the end', async () => {
    const file = join(home, 'long.jsonl');
    const long = (second: number): Row => answer(second, {}, { content: [{ type: 'text', text: 'x'.repeat(90_000) }] });
    const rows: Row[] = [user(0, 'Do it'), failure(1)];
    for (let i = 0; i < MAX_CONNECTION_BREAK_TRIES; i += 1) rows.push(ours(3 * i + 2), long(3 * i + 3), failure(3 * i + 4));
    writeFileSync(file, lines(...rows));
    expect((await readConnectionBreak(file))?.tries).toBe(MAX_CONNECTION_BREAK_TRIES);
  });

  it('opens an unchanged file once and a changed file again', async () => {
    const file = join(home, 'a.jsonl');
    writeFileSync(file, lines(failure(1)));
    expect((await readConnectionBreak(file))?.key).toBe('error-1');
    expect((await readConnectionBreak(file))?.key).toBe('error-1');
    expect(fsp.open).toHaveBeenCalledTimes(1);
    writeFileSync(file, lines(failure(1), user(2, 'Go on')));
    utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect(await readConnectionBreak(file)).toBeNull();
    expect(fsp.open).toHaveBeenCalledTimes(2);
  });

  it('answers null for a missing file', async () => {
    expect(await readConnectionBreak(join(home, 'gone.jsonl'))).toBeNull();
  });

  it('reads an agent by its newest session only', async () => {
    const workspace = join(home, 'workspace');
    const options = { agentsDirOverride: join(home, 'agents'), claudeProjectsDirOverride: join(home, 'projects') };
    const projectDir = claudeProjectDir(workspace, options.claudeProjectsDirOverride);
    const agentDir = join(options.agentsDirOverride, 'agent-pan-1');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const session = (sessionId: string) => ({ sessionId, at: at(0), source: 'test', harness: 'claude-code' });
    writeFileSync(join(agentDir, 'sessions.json'), lines(session('older'), session('newest')));
    writeFileSync(join(projectDir, 'older.jsonl'), lines(failure(1)));
    const agent = { id: 'agent-pan-1', workspace, harness: 'claude-code', model: 'claude-opus-5-5' };

    expect(await readAgentConnectionBreak(agent, options)).toBeNull();
    writeFileSync(join(projectDir, 'newest.jsonl'), lines(failure(2)));
    expect((await readAgentConnectionBreak(agent, options))?.key).toBe('error-2');
    expect(await readAgentConnectionBreak({ ...agent, model: 'gpt-6.3-astra' }, options)).toBeNull();
    expect(await readAgentConnectionBreak({ ...agent, workspace: null }, options)).toBeNull();
  });
});

describe('isConnectionBreakCovered', () => {
  it('covers Claude Code on an Anthropic model only', () => {
    expect(isConnectionBreakCovered(undefined, 'claude-opus-5-5')).toBe(true);
    expect(isConnectionBreakCovered('claude-code', 'claude-sonnet-5-6')).toBe(true);
    expect(isConnectionBreakCovered('claude-code', 'gpt-6.3-astra')).toBe(false);
    expect(isConnectionBreakCovered('claude-code', 'k3')).toBe(false);
    expect(isConnectionBreakCovered('claude-code', null)).toBe(false);
    expect(isConnectionBreakCovered('claude-code', 'no-such-model')).toBe(false);
    expect(isConnectionBreakCovered('codex', 'claude-opus-5-5')).toBe(false);
  });
});

it('names its sender and approves nothing', () => {
  expect(CONNECTION_BREAK_CONTINUE_TEXT).toMatch(/^\[Overdeck\] The connection to Claude broke/);
  expect(CONNECTION_BREAK_CONTINUE_TEXT).toContain('not from the operator');
  expect(CONNECTION_BREAK_CONTINUE_TEXT).toContain('approves nothing');
});
