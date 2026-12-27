/** PAN-7338: transcripts become model, tool and gate intervals, by the same rules for Claude Code and Codex. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { TranscriptCandidateKind } from '../../session-history.js';
import { hasTranscriptReader, readTranscriptActivity, type TranscriptActivityQuery } from '../transcript-activity.js';

const T0 = Date.parse('2026-12-20T10:00:00.000Z');
const SEC = 1_000;
const MIN = 60 * SEC;
const SESSION = '11111111-2222-4333-8444-555555555555';
let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'transcript-activity-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const iso = (ms: number) => new Date(T0 + ms).toISOString();
const span = (from: number, to: number) => [T0 + from, T0 + to];
type Line = Record<string, unknown> | string;

function write(lines: Line[], path = join(dir, `${SESSION}.jsonl`)): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n'));
  return path;
}
const read = (path: string, patch: Partial<TranscriptActivityQuery> = {}) =>
  readTranscriptActivity({ path, kind: 'claude', branch: null, sinceMs: T0, untilMs: T0 + 24 * 60 * MIN, ...patch });

const base = (at: number, extra: Line = {}) => ({ timestamp: iso(at), gitBranch: 'feature/x', cwd: '/work/x', ...(extra as object) });
const prompt = (at: number, content = 'go', extra: Line = {}) => ({ type: 'user', message: { role: 'user', content }, ...base(at, extra) });
const said = (at: number, extra: Line = {}, model = 'claude-opus-5-6') =>
  ({ type: 'assistant', message: { model, content: [{ type: 'text', text: 'ok' }] }, ...base(at, extra) });
const call = (at: number, id: string, name: string, input: Record<string, unknown> = {}, extra: Line = {}) =>
  ({ type: 'assistant', message: { model: 'claude-opus-5-6', content: [{ type: 'tool_use', id, name, input }] }, ...base(at, extra) });
const bash = (at: number, id: string, command: string, extra: Line = {}) => call(at, id, 'Bash', { command }, extra);
const result = (at: number, id: string, extra: Line = {}) =>
  ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'out' }] }, ...base(at, extra) });
const notification = (id: string) => `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n</task-notification>`;
const enqueued = (at: number, id: string) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(at), content: notification(id) });

describe('readTranscriptActivity', () => {
  const story = {
    firstAt: T0,
    lastAt: T0 + 90 * SEC,
    model: [span(0, 10 * SEC), span(12 * SEC, 20 * SEC), span(80 * SEC, 90 * SEC)],
    tool: [span(10 * SEC, 12 * SEC)],
    gateCommand: [span(20 * SEC, 80 * SEC)],
    queuedGate: true,
    folders: ['/work/x'],
  };

  it('reads the story of a Claude Code session', async () => {
    const path = write([
      { type: 'last-prompt', timestamp: iso(0) },
      prompt(0),
      call(10 * SEC, 'a', 'Read', { file_path: '/work/x/a.ts' }),
      result(12 * SEC, 'a'),
      '{"type":"assistant","torn',
      bash(20 * SEC, 'b', 'npx vitest run src/a.test.ts'),
      result(80 * SEC, 'b'),
      said(90 * SEC),
    ]);
    expect(await read(path)).toEqual(story);
  });

  it('reads the same story of a Codex session', async () => {
    const line = (at: number, type: string, payload: Record<string, unknown>) => ({ timestamp: iso(at), type, payload });
    const path = write([
      line(0, 'session_meta', { git: { branch: 'feature/x' } }),
      line(0, 'turn_context', { cwd: '/work/x' }),
      line(0, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage' } }),
      line(10 * SEC, 'response_item', { type: 'reasoning' }),
      line(10 * SEC, 'response_item', { type: 'custom_tool_call', call_id: 'a', name: 'exec', input: 'tools.read("a.ts")' }),
      line(11 * SEC, 'event_msg', { type: 'token_count' }),
      line(12 * SEC, 'response_item', { type: 'custom_tool_call_output', call_id: 'a' }),
      line(20 * SEC, 'response_item', { type: 'function_call', call_id: 'b', name: 'shell', arguments: '{"cmd":"npx vitest run src/a.test.ts"}' }),
      line(80 * SEC, 'response_item', { type: 'function_call_output', call_id: 'b' }),
      line(90 * SEC, 'response_item', { type: 'message', role: 'assistant' }),
    ], join(dir, 'rollout-1.jsonl'));
    expect(await read(path, { kind: 'codex', branch: 'feature/x' })).toEqual(story);
    expect(await read(path, { kind: 'codex', branch: 'feature/y' })).toMatchObject({ firstAt: null, model: [], gateCommand: [], folders: [] });
  });

  it.each([
    ['the queue', (at: number, id: string) => enqueued(at, id)],
    ['a user record', (at: number, id: string) => prompt(at, notification(id))],
  ])('ends a gate in the background at its notification in %s', async (_where, notify) => {
    const path = write([
      prompt(0),
      bash(10 * SEC, 'gate', 'npm run typecheck'),
      result(11 * SEC, 'gate'),
      bash(20 * SEC, 'server', 'npm run dev'),
      result(21 * SEC, 'server'),
      said(30 * SEC),
      notify(10 * SEC + 5 * MIN, 'gate'),
      notify(10 * SEC + 6 * MIN, 'server'),
      notify(10 * SEC + 7 * MIN, 'gate'),
    ]);
    expect(await read(path)).toMatchObject({
      model: [span(0, 10 * SEC), span(11 * SEC, 20 * SEC), span(21 * SEC, 30 * SEC)],
      tool: [span(20 * SEC, 21 * SEC)],
      gateCommand: [span(10 * SEC, 11 * SEC), span(10 * SEC, 10 * SEC + 5 * MIN)],
    });
  });

  it('counts a build in the background until its notification (PAN-7371)', async () => {
    const path = write([
      prompt(0),
      bash(10 * SEC, 'build', 'npm run build'),
      result(11 * SEC, 'build'),
      said(30 * SEC),
      prompt(10 * SEC + 3 * MIN, notification('build')),
    ]);
    expect(await read(path)).toMatchObject({
      tool: [],
      gateCommand: [span(10 * SEC, 11 * SEC), span(10 * SEC, 10 * SEC + 3 * MIN)],
      queuedGate: false,
    });
  });

  it('gives no model time to a long gap or a record the harness wrote', async () => {
    const path = write([prompt(0), said(11 * MIN), prompt(12 * MIN), said(13 * MIN, {}, '<synthetic>'), said(14 * MIN)]);
    expect((await read(path))!.model).toEqual([span(13 * MIN, 14 * MIN)]);
  });

  it.each([
    ['Bash', { command: 'sleep 30' }],
    ['Bash', { command: 'until test -f x; do sleep 5; done' }],
    ['Bash', { command: 'pan ci wait feature/x' }],
    ['AskUserQuestion', {}],
    ['Agent', { prompt: 'look' }],
    ['mcp__overdeck__wait_ci', {}],
  ])('gives no time to waiting: %s %j', async (name, input) => {
    const path = write([prompt(0), call(SEC, 'a', name, input), result(60 * SEC, 'a')]);
    expect(await read(path)).toMatchObject({ model: [span(0, SEC)], tool: [], gateCommand: [], queuedGate: false });
  });

  it.each([
    ['npx vitest run a.test.ts', 'gateCommand', true],
    ['cd x && npx playwright test', 'gateCommand', true],
    ['npm run lint:changed', 'gateCommand', false],
    ['npm run build', 'gateCommand', false],
    ['cd x && npm run build:dashboard', 'gateCommand', false],
    ['cat build.log', 'tool', false],
    ['grep vitest package.json', 'tool', false],
  ] as const)('knows the kind of %s', async (command, kind, queuedGate) => {
    const path = write([prompt(0), bash(SEC, 'a', command), result(9 * SEC, 'a')]);
    expect(await read(path)).toMatchObject({ tool: [], gateCommand: [], [kind]: [span(SEC, 9 * SEC)], queuedGate });
  });

  it('gives no time to a call the operator interrupted', async () => {
    const path = write([prompt(0), call(SEC, 'a', 'Edit'), prompt(60 * SEC), said(61 * SEC)]);
    expect(await read(path)).toMatchObject({ model: [span(0, SEC), span(60 * SEC, 61 * SEC)], tool: [] });
  });

  it('counts only the records of the asked branch, from sinceMs to untilMs', async () => {
    const other = { gitBranch: 'main', cwd: '/work/main' };
    const path = write([
      prompt(0),
      said(5 * SEC),
      prompt(20 * SEC, 'go', other),
      bash(21 * SEC, 'a', 'npx vitest run', other),
      result(30 * SEC, 'a', other),
      prompt(40 * SEC, 'go', { cwd: '/work/x/src' }),
      said(43 * SEC),
      prompt(50 * SEC),
      said(65 * SEC),
    ]);
    expect(await read(path, { branch: 'feature/x', sinceMs: T0 + 10 * SEC, untilMs: T0 + 60 * SEC })).toEqual({
      firstAt: T0 + 40 * SEC, lastAt: T0 + 50 * SEC, model: [span(40 * SEC, 43 * SEC)], tool: [], gateCommand: [], queuedGate: false, folders: ['/work/x/src', '/work/x'],
    });
  });

  it('includes the subagents of a session, with the same branch filter', async () => {
    const path = write([prompt(10 * SEC), said(12 * SEC)]);
    write([prompt(20 * SEC), said(25 * SEC), prompt(30 * SEC, 'go', { gitBranch: 'main' }), said(31 * SEC, { gitBranch: 'main' })],
      join(dir, SESSION, 'subagents', 'agent-a1.jsonl'));
    expect((await read(path, { branch: 'feature/x' }))!.model).toEqual([span(10 * SEC, 12 * SEC), span(20 * SEC, 25 * SEC)]);
    expect((await read(path))!.model).toHaveLength(3);
  });

  it('takes the last record from the main file and the subagents', async () => {
    const path = write([prompt(10 * SEC), said(40 * SEC)]);
    write([prompt(20 * SEC), said(25 * SEC)], join(dir, SESSION, 'subagents', 'agent-a1.jsonl'));
    expect(await read(path)).toMatchObject({ firstAt: T0 + 10 * SEC, lastAt: T0 + 40 * SEC });
    write([prompt(20 * SEC), said(55 * SEC)], join(dir, SESSION, 'subagents', 'agent-a2.jsonl'));
    expect((await read(path))!.lastAt).toBe(T0 + 55 * SEC);
  });

  const codexCall = async (type: 'function_call' | 'custom_tool_call', name: string, payload: Record<string, unknown>) => {
    const line = (at: number, item: Record<string, unknown>) => ({ timestamp: iso(at), type: 'response_item', payload: item });
    const path = write([
      line(SEC, { type, call_id: 'a', name, ...payload }),
      line(9 * SEC, { type: `${type}_output`, call_id: 'a' }),
    ], join(dir, 'rollout-2.jsonl'));
    return read(path, { kind: 'codex' });
  };

  it('reads the command of a Codex function_call from its JSON arguments (PAN-7362)', async () => {
    expect(await codexCall('function_call', 'shell', { arguments: '{"cmd":"tsc --noEmit"}' }))
      .toMatchObject({ tool: [], gateCommand: [span(SEC, 9 * SEC)], queuedGate: true });
    for (const args of ['{"cmd":"sleep 60"}', '{"command":"sleep 60"}']) {
      expect(await codexCall('function_call', 'shell', { arguments: args })).toMatchObject({ tool: [], gateCommand: [], queuedGate: false });
    }
  });

  it.each([
    ['arguments that are not JSON', 'function_call', 'shell', { arguments: 'sleep 60' }, [], []],
    ['arguments that are a JSON array', 'function_call', 'shell', { arguments: '["cd x && tsc"]' }, [], [span(SEC, 9 * SEC)]],
    ['the JavaScript of exec', 'custom_tool_call', 'exec', { input: 'tools.exec_command({cmd:"npx vitest run a.test.ts"})' }, [], [span(SEC, 9 * SEC)]],
  ] as const)('keeps the raw text of %s', async (_what, type, name, payload, tool, gateCommand) => {
    expect(await codexCall(type, name, payload)).toMatchObject({ tool, gateCommand });
  });

  it('returns null for a missing file and for a harness without a reader', async () => {
    expect(await read(join(dir, 'none.jsonl'))).toBeNull();
    expect(await read(write([prompt(0)]), { kind: 'kimi' })).toBeNull();
    const kinds: TranscriptCandidateKind[] = ['claude', 'codex', 'kimi', 'pi'];
    expect(kinds.filter(hasTranscriptReader)).toEqual(['claude', 'codex']);
  });
});
