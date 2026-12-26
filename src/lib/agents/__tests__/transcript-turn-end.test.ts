/** PAN-7135: when the newest finished turn of a transcript ended, per transcript kind, and how little is read to know it. */
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessTranscriptKind } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ opens: 0, reads: [] as Array<{ position: number; length: number }> }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      io.opens += 1;
      const handle = await actual.open(...args);
      const read = handle.read.bind(handle) as (...input: unknown[]) => unknown;
      Object.assign(handle, {
        read: (buffer: Buffer, offset: number, length: number, position: number) => {
          io.reads.push({ position, length });
          return read(buffer, offset, length, position);
        },
      });
      return handle;
    },
  };
});

import { _resetTurnEndCacheForTests, newestTurnEndSince, turnEndOfLine } from '../transcript-turn-end.js';

const T0 = Date.parse('2026-12-20T10:00:00.000Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const ms = (minutes: number) => T0 + minutes * 60_000;

const claude = (minutes: number, stopReason: string | null, extra: Record<string, unknown> = {}, message: Record<string, unknown> = {}) => ({
  type: 'assistant', isSidechain: false, timestamp: at(minutes),
  message: { role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'Done.' }], stop_reason: stopReason, ...message },
  ...extra,
});
const claudePrompt = (minutes: number, text = 'next') => ({ type: 'user', timestamp: at(minutes), message: { role: 'user', content: text } });
const pi = (stopReason: string, role = 'assistant') => ({ type: 'message', timestamp: at(1), message: { role, stopReason, timestamp: 5 } });
const synthetic = (text: string) => ({ model: '<synthetic>', content: [{ type: 'text', text }] });

function fixtureLine(path: string, marker: string): string {
  const line = readFileSync(join(process.cwd(), 'tests/fixtures', path), 'utf8').split('\n').find((entry) => entry.includes(marker));
  if (!line) throw new Error(`No ${marker} line in ${path}`);
  return line;
}

describe('turnEndOfLine', () => {
  const ends: Array<[string, HarnessTranscriptKind, unknown]> = [
    ['a Claude end_turn', 'claude-jsonl', claude(1, 'end_turn')],
    ['a Claude max_tokens stop', 'claude-jsonl', claude(1, 'max_tokens')],
    ['a Claude API error', 'claude-jsonl', claude(1, 'stop_sequence', { isApiErrorMessage: true }, synthetic("You've hit your weekly limit"))],
    ['a Pi stop in a file read as Claude', 'claude-jsonl', pi('stop')],
    ['a Codex task_complete', 'codex-rollout-jsonl', { timestamp: at(1), type: 'event_msg', payload: { type: 'task_complete' } }],
    ['an ACP turn_completed', 'acp-jsonl', { timestamp: at(1), role: 'system', event: 'turn_completed', stopReason: 'end_turn' }],
    ['an ACP prompt_failed', 'acp-jsonl', { timestamp: at(1), role: 'system', event: 'prompt_failed' }],
    ['a Kimi end_turn', 'kimi-wire-jsonl', { type: 'context.append_loop_event', event: { type: 'step.end', finishReason: 'end_turn' }, time: ms(1) }],
    ['a Pi stop', 'ohmypi-jsonl', pi('stop')],
    ['a Pi length stop', 'ohmypi-jsonl', pi('length')],
    ['a Prime Agent stop', 'prime-agent-jsonl', pi('stop')],
    ['a Muse terminal event', 'muse-jsonl', { recorded_at: ms(1) * 1000, payload: { kind: 'run', event: { kind: 'terminal' } } }],
  ];
  it.each(ends)('returns the time of %s', (_name, kind, record) => {
    expect(turnEndOfLine(JSON.stringify(record), kind)).toBe(ms(1));
  });

  const others: Array<[string, HarnessTranscriptKind, unknown]> = [
    ['a Claude tool_use', 'claude-jsonl', claude(1, 'tool_use')],
    ['a Claude record still streaming', 'claude-jsonl', claude(1, null)],
    ['a Claude sidechain record', 'claude-jsonl', claude(1, 'end_turn', { isSidechain: true })],
    ['"No response requested."', 'claude-jsonl', claude(1, 'stop_sequence', {}, synthetic('No response requested.'))],
    ['a Claude record with an unparsable time', 'claude-jsonl', claude(1, 'end_turn', { timestamp: 'soon' })],
    ['a Codex turn_aborted', 'codex-rollout-jsonl', { timestamp: at(1), type: 'event_msg', payload: { type: 'turn_aborted' } }],
    ['a Codex reply that quotes task_complete', 'codex-rollout-jsonl', { timestamp: at(1), type: 'response_item', payload: { type: 'message', content: ['task_complete'] } }],
    ['a cancelled ACP turn', 'acp-jsonl', { timestamp: at(1), role: 'system', event: 'turn_completed', stopReason: 'cancelled' }],
    ['a stalled ACP prompt', 'acp-jsonl', { timestamp: at(1), role: 'system', event: 'prompt_stalled' }],
    ['a Kimi tool step', 'kimi-wire-jsonl', { type: 'context.append_loop_event', event: { type: 'step.end', finishReason: 'tool_use' }, time: ms(1) }],
    ['a Kimi error', 'kimi-wire-jsonl', { type: 'context.append_loop_event', event: { type: 'step.end', finishReason: 'error' }, time: ms(1) }],
    ['a Pi error', 'ohmypi-jsonl', pi('error')],
    ['a Pi turn the operator stopped', 'ohmypi-jsonl', pi('aborted')],
    ['a Prime Agent error', 'prime-agent-jsonl', pi('error')],
    ['a Muse event that is not terminal', 'muse-jsonl', { recorded_at: ms(1) * 1000, payload: { kind: 'run', event: { kind: 'started', note: 'terminal' } } }],
    ['a Muse terminal event without a time', 'muse-jsonl', { payload: { kind: 'run', event: { kind: 'terminal' } } }],
  ];
  it.each(others)('returns null for %s', (_name, kind, record) => {
    expect(turnEndOfLine(JSON.stringify(record), kind)).toBeNull();
  });

  it('reads the real Kimi and Muse captures', () => {
    const kimi = fixtureLine('kimi/wire.jsonl', '"finishReason": "end_turn"');
    expect(turnEndOfLine(kimi, 'kimi-wire-jsonl')).toBe((JSON.parse(kimi) as { time: number }).time);
    expect(turnEndOfLine(fixtureLine('muse/echo-session.jsonl', '"terminal"'), 'muse-jsonl')).toBe(1788882380671);
  });

  it('returns null for a cut line', () => {
    expect(turnEndOfLine(JSON.stringify(claude(1, 'end_turn')).slice(10), 'claude-jsonl')).toBeNull();
  });
});

describe('newestTurnEndSince', () => {
  let dir: string;
  let path: string;

  const lines = (...records: unknown[]) => records.map((record) => `${JSON.stringify(record)}\n`).join('');
  const filler = (bytes: number) => lines({ type: 'user', timestamp: at(0), message: { content: 'x'.repeat(bytes) } });
  const touch = (minutes: number) => utimesSync(path, new Date(ms(minutes)), new Date(ms(minutes)));
  const read = (sinceMs = ms(0)) => newestTurnEndSince(path, 'claude-jsonl', sinceMs);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pan-7135-turn-end-'));
    path = join(dir, 'session.jsonl');
    _resetTurnEndCacheForTests();
    io.opens = 0;
    io.reads = [];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns the finished turn while a later turn runs', async () => {
    writeFileSync(path, lines(claudePrompt(1), claude(2, 'end_turn'), claudePrompt(3), claude(4, 'tool_use')));
    expect(await read()).toBe(ms(2));
    expect(await read(ms(2))).toBeNull();
  });

  it('takes the newest time, not the last line', async () => {
    writeFileSync(path, lines(claude(5, 'end_turn'), claude(3, 'end_turn')));
    expect(await read()).toBe(ms(5));
  });

  it('opens nothing when the file was not written after sinceMs', async () => {
    writeFileSync(path, lines(claude(2, 'end_turn')));
    touch(10);
    expect(await read(ms(10))).toBeNull();
    expect(io.opens).toBe(0);
    expect(await read(ms(1))).toBe(ms(2));
    expect(io.opens).toBe(1);
  });

  it('does not open an unchanged file again, whatever sinceMs is', async () => {
    writeFileSync(path, lines(claude(2, 'end_turn')));
    expect(await read(ms(3))).toBeNull();
    expect(await read(ms(1))).toBe(ms(2));
    expect(io.opens).toBe(1);
  });

  it('reads only the bytes that were added', async () => {
    writeFileSync(path, lines(claudePrompt(1, 'déjà vu ✓'), claude(2, 'end_turn')));
    const before = statSync(path).size;
    expect(await read()).toBe(ms(2));
    io.reads = [];
    const added = lines(claude(3, 'end_turn'), claudePrompt(4, 'é'.repeat(400)));
    appendFileSync(path, added);
    expect(await read()).toBe(ms(3));
    expect(io.reads).toEqual([{ position: before, length: Buffer.byteLength(added) }]);
  });

  it('scans a file that shrank again, and forgets its old turn end', async () => {
    const first = lines(claude(2, 'end_turn'));
    writeFileSync(path, first + lines(claude(5, 'end_turn')));
    expect(await read()).toBe(ms(5));
    truncateSync(path, Buffer.byteLength(first));
    expect(await read()).toBe(ms(2));
  });

  it('scans a file that was replaced again', async () => {
    writeFileSync(path, lines(claude(5, 'end_turn')));
    expect(await read()).toBe(ms(5));
    const next = join(dir, 'next.jsonl');
    writeFileSync(next, lines(claudePrompt(1), claude(3, 'end_turn'), claudePrompt(4)));
    renameSync(next, path);
    expect(await read()).toBe(ms(3));
  });

  it('leaves an incomplete last line for the next call', async () => {
    const line = lines(claude(4, 'end_turn', {}, { content: [{ type: 'text', text: 'Terminé ✓' }] }));
    writeFileSync(path, lines(claude(2, 'end_turn')) + line.slice(0, -20));
    expect(await read()).toBe(ms(2));
    appendFileSync(path, line.slice(-20));
    expect(await read()).toBe(ms(4));
  });

  it('skips a cut first line', async () => {
    // The 256 KiB tail starts inside the first record.
    writeFileSync(path, lines(claude(9, 'end_turn', {}, { content: 'x'.repeat(200_000) }), claude(2, 'end_turn')) + filler(100_000));
    expect(await read()).toBe(ms(2));
    expect(io.reads).toHaveLength(1);
  });

  it('looks further back, at most 4 MiB, when the first 256 KiB end no turn', async () => {
    const tail = filler(300 * 1024);
    writeFileSync(path, lines(claude(2, 'end_turn')) + tail);
    expect(await read()).toBe(ms(2));
    expect(io.reads.map((entry) => entry.length)).toEqual([256 * 1024, statSync(path).size]);

    _resetTurnEndCacheForTests();
    io.reads = [];
    writeFileSync(path, lines(claude(2, 'end_turn')) + filler(5 * 1024 * 1024));
    expect(await read()).toBeNull();
    expect(io.reads.map((entry) => entry.length)).toEqual([256 * 1024, 4 * 1024 * 1024]);
  });

  it('keeps the known turn end when more than 4 MiB was added', async () => {
    writeFileSync(path, lines(claude(2, 'end_turn')));
    expect(await read()).toBe(ms(2));
    io.reads = [];
    appendFileSync(path, filler(5 * 1024 * 1024));
    expect(await read()).toBe(ms(2));
    expect(io.reads.map((entry) => entry.length)).toEqual([4 * 1024 * 1024]);
  });

  it('returns null for a missing file and for a directory', async () => {
    expect(await newestTurnEndSince(join(dir, 'missing.jsonl'), 'claude-jsonl', 0)).toBeNull();
    expect(await newestTurnEndSince(dir, 'claude-jsonl', 0)).toBeNull();
  });
});
