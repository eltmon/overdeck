import { describe, expect, it } from 'vitest';

import { isSummaryForkMessage, type ChatMessage, type WorkLogEntry } from '@overdeck/contracts';

import {
  KEPT_HISTORY_SEED_MARKER,
  renderKeptHistorySeed,
} from '../../../../src/lib/conversations/kept-history-seed.js';

function msg(id: string, role: ChatMessage['role'], text: string, second: number): ChatMessage {
  return { id, role, text, createdAt: new Date(Date.UTC(2026, 11, 2, 12, 0, second)).toISOString() };
}

function tool(id: string, title: string, input: Record<string, unknown>, second: number, command?: string): WorkLogEntry {
  return {
    id,
    label: title,
    toolTitle: title,
    tone: 'tool',
    toolInput: input,
    ...(command === undefined ? {} : { command }),
    createdAt: new Date(Date.UTC(2026, 11, 2, 12, 0, second)).toISOString(),
  };
}

const rows: ChatMessage[] = [
  msg('u1', 'user', 'first question', 1),
  msg('a1', 'assistant', 'first answer', 2),
  msg('u2', 'user', 'second question', 3),
  msg('a2', 'assistant', 'second answer', 5),
];

describe('renderKeptHistorySeed (PAN-5852 D-7)', () => {
  it('starts with the fork-context marker line, then a blank line and each turn', () => {
    const seed = renderKeptHistorySeed(rows);
    expect(seed).toBe([
      KEPT_HISTORY_SEED_MARKER,
      '',
      '### User\nfirst question',
      '',
      '### Assistant\nfirst answer',
      '',
      '### User\nsecond question',
      '',
      '### Assistant\nsecond answer',
    ].join('\n'));
    expect(isSummaryForkMessage(seed)).toBe(true);
    expect(seed.split('\n')[0]).toBe(
      '**Do not take any action.** This is context from a prior conversation fork. Read it, then wait for the next message.',
    );
  });

  it('renders tool calls as one line each, in the turn they ran in, with the input cut to 120 characters', () => {
    const long = Array.from({ length: 500 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
    const seed = renderKeptHistorySeed(rows, 40_000, [tool('t1', 'Bash', { command: long }, 4, long)]);
    const lines = seed.split('\n').filter((l) => l.startsWith('- Bash: '));
    expect(lines).toEqual([`- Bash: ${long.slice(0, 120)}`]);
    // The tool ran between u2 and a2, so it sits in the second turn.
    expect(seed.indexOf('second question')).toBeLessThan(seed.indexOf('- Bash: '));
    expect(seed.indexOf('- Bash: ')).toBeLessThan(seed.indexOf('second answer'));
  });

  it('falls back to the JSON input when the entry has no command or detail', () => {
    const seed = renderKeptHistorySeed(rows, 40_000, [tool('t1', 'Read', { file_path: '/a/b.ts' }, 4)]);
    expect(seed).toContain('- Read: {"file_path":"/a/b.ts"}');
  });

  it('ignores system rows and non-tool work-log entries', () => {
    const seed = renderKeptHistorySeed(
      [...rows, msg('s1', 'system', 'system notice', 6)],
      40_000,
      [{ id: 'th', label: 'Thinking', tone: 'thinking', createdAt: rows[0]!.createdAt }],
    );
    expect(seed).not.toContain('system notice');
    expect(seed).not.toContain('Thinking');
  });

  it('drops the oldest turns whole when over budget and says how many', () => {
    const full = renderKeptHistorySeed(rows);
    const seed = renderKeptHistorySeed(rows, full.length - 1);
    expect(seed.split('\n').slice(0, 2)).toEqual([KEPT_HISTORY_SEED_MARKER, '(1 earlier turns omitted)']);
    expect(seed).not.toContain('first question');
    expect(seed).not.toContain('first answer');
    expect(seed).toContain('### User\nsecond question');
    expect(seed.length).toBeLessThanOrEqual(full.length - 1);
  });

  it('never exceeds the budget, even when the newest turn alone is too long', () => {
    const big = [msg('u1', 'user', 'q', 1), msg('a1', 'assistant', 'y'.repeat(5_000), 2)];
    const seed = renderKeptHistorySeed(big, 1_000);
    expect(seed.length).toBeLessThanOrEqual(1_000);
    expect(seed.startsWith(KEPT_HISTORY_SEED_MARKER)).toBe(true);
  });

  it('defaults to a 40 000-character budget', () => {
    const many = Array.from({ length: 100 }, (_, i) => [
      msg(`u${i}`, 'user', `q${i} ${'a'.repeat(400)}`, i * 2),
      msg(`a${i}`, 'assistant', `r${i} ${'b'.repeat(400)}`, i * 2 + 1),
    ]).flat();
    const seed = renderKeptHistorySeed(many);
    expect(seed.length).toBeLessThanOrEqual(40_000);
    expect(seed).toMatch(/\(\d+ earlier turns omitted\)/);
    expect(seed).toContain('r99 ');
  });

  it('renders only the marker for an empty history', () => {
    expect(renderKeptHistorySeed([])).toBe(KEPT_HISTORY_SEED_MARKER);
  });
});
