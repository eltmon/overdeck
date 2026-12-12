/**
 * PAN-5853 WI-5a: `turnEnded` is affirmative turn-completion evidence from a real
 * Claude transcript, never inferred from staleness. A stale file whose last turn is
 * still open reads `isWorking: false` (the PAN-1635 staleness guard) but
 * `turnEnded: false`. The chunk size is lowered to 4 KiB so a transcript larger
 * than one chunk proves the summary reads to the end of the file.
 */
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../types.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../types.js')>()),
  MAX_READ_BYTES: 4096,
}));

import { summarizeConversationActivity } from '../activity-summary.js';

let testDir: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'overdeck-activity-turn-ended-'));
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
});

function userPrompt(text: string, timestamp: string): Record<string, unknown> {
  return { type: 'user', uuid: `u-${timestamp}`, timestamp, message: { role: 'user', content: [{ type: 'text', text }] } };
}

function assistant(id: string, content: unknown[], stopReason: string, timestamp: string): Record<string, unknown> {
  return { type: 'assistant', uuid: `a-${id}`, timestamp, message: { id, role: 'assistant', content, stop_reason: stopReason } };
}

/** Write a transcript and set its mtime `ageMs` in the past. */
function transcript(name: string, records: Record<string, unknown>[], ageMs: number): string {
  const file = join(testDir, `${name}.jsonl`);
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(file, at, at);
  return file;
}

const TEN_MINUTES = 10 * 60_000;

describe('summarizeConversationActivity turnEnded (PAN-5853 WI-5a)', () => {
  it('a transcript ending in an end_turn assistant message has turnEnded true', async () => {
    const file = transcript('ended', [
      userPrompt('Archive the successors.', '2026-12-02T10:00:00.000Z'),
      assistant('msg-1', [{ type: 'text', text: 'Done.' }], 'end_turn', '2026-12-02T10:00:05.000Z'),
    ], TEN_MINUTES);

    const summary = await summarizeConversationActivity(file);

    expect(summary.isWorking).toBe(false);
    expect(summary.turnEnded).toBe(true);
  });

  it('a thinking block in the completed response itself is not later work (same record, same timestamp)', async () => {
    const file = transcript('thinking-reply', [
      userPrompt('Why?', '2026-12-02T10:00:00.000Z'),
      assistant('msg-1', [{ type: 'thinking', thinking: 'Considering.', signature: 's' }, { type: 'text', text: 'Because.' }], 'end_turn', '2026-12-02T10:00:05.000Z'),
    ], TEN_MINUTES);

    const summary = await summarizeConversationActivity(file);

    expect(summary.turnEnded).toBe(true);
  });

  it('a stale transcript ending in an unanswered tool_use has isWorking false and turnEnded false', async () => {
    const file = transcript('open-tool', [
      userPrompt('Run the suite.', '2026-12-02T10:00:00.000Z'),
      assistant('msg-1', [
        { type: 'text', text: 'Running it.' },
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } },
      ], 'tool_use', '2026-12-02T10:00:05.000Z'),
    ], TEN_MINUTES);

    const summary = await summarizeConversationActivity(file);

    expect(summary.isWorking).toBe(false);
    expect(summary.turnEnded).toBe(false);
  });

  it('a transcript whose last record is a user prompt has turnEnded false', async () => {
    const file = transcript('user-last', [
      userPrompt('First.', '2026-12-02T10:00:00.000Z'),
      assistant('msg-1', [{ type: 'text', text: 'Ok.' }], 'end_turn', '2026-12-02T10:00:05.000Z'),
      userPrompt('Now the second thing.', '2026-12-02T10:01:00.000Z'),
    ], TEN_MINUTES);

    const summary = await summarizeConversationActivity(file);

    expect(summary.turnEnded).toBe(false);
  });

  it('reads past the first chunk: a transcript larger than one read whose turn ended later has turnEnded true', async () => {
    // The first 4 KiB chunk ends inside the padding while the Bash tool is still
    // pending; only the tail holds its result and the end_turn reply.
    const padding = Array.from({ length: 12 }, (_, index) => ({
      type: 'file-history-snapshot', messageId: `snap-${index}`, snapshot: { pad: 'x'.repeat(500) },
    }));
    const file = transcript('large', [
      userPrompt('Run the suite.', '2026-12-02T10:00:00.000Z'),
      assistant('msg-1', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }], 'tool_use', '2026-12-02T10:00:05.000Z'),
      ...padding,
      { type: 'user', uuid: 'u-result', timestamp: '2026-12-02T10:01:00.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } },
      assistant('msg-2', [{ type: 'text', text: 'All green.' }], 'end_turn', '2026-12-02T10:01:05.000Z'),
    ], TEN_MINUTES);

    const summary = await summarizeConversationActivity(file);

    expect(summary.lastMessageId).toEqual(expect.any(String));
    expect(summary.messageCount).toBeGreaterThanOrEqual(2);
    expect(summary.turnEnded).toBe(true);
  });
});
