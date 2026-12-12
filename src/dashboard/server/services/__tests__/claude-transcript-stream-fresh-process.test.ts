/**
 * PAN-6467: a reload starts a new server process, whose subagent human-input
 * scanner cache is empty, so the first subagent listing reads every subagent
 * transcript from byte 0 (minutes on a busy conversation). This test models
 * that process with a fresh module graph, the real watchConversation and the
 * real startSubagentListPolling. Only two things are replaced: the subagent
 * read, which never finishes here, and the worker parse, which runs in-process.
 *
 * An append after the first event must still arrive as a delta.
 *
 * Real timers on purpose: the test waits on real fs.watch I/O, not on a delay,
 * and fake timers that gate real I/O time out on CI.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConversationEvent } from '@overdeck/contracts';
import { Effect, Fiber, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  /** Calls to the subagent read, so the test can prove the first listing is stuck in it. */
  sidechainReads: [] as string[],
}));

vi.mock('../../../../lib/transcript-landing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/transcript-landing.js')>()),
  readSidechainHumanInputs: (path: string) => {
    mocks.sidechainReads.push(path);
    return new Promise(() => undefined);
  },
}));

vi.mock('../shared-transcript-parser.js', async (importOriginal) => {
  const { parseEntireConversation } = await import('../conversation/parser.js');
  return {
    ...(await importOriginal<typeof import('../shared-transcript-parser.js')>()),
    sharedTranscriptParser: () => (file: string) => parseEntireConversation(file, { flushPendingToolUse: false }),
  };
});

function userRecord(uuid: string, timestamp: string, text: string): string {
  return `${JSON.stringify({ type: 'user', uuid, timestamp, message: { content: [{ type: 'text', text }] } })}\n`;
}

function texts(events: ConversationEvent[]): string[] {
  return events.flatMap((event) => (event.kind === 'messages' ? event.messages.map((message) => message.text) : []));
}

let testDir: string;
let fiber: Fiber.Fiber<void, unknown> | null = null;

beforeEach(() => {
  // A new server process: the shared human-input scanner and the shared pollers start empty.
  vi.resetModules();
  mocks.sidechainReads = [];
  testDir = mkdtempSync(join(tmpdir(), 'pan-6467-'));
});

afterEach(async () => {
  if (fiber) await Effect.runPromise(Fiber.interrupt(fiber));
  fiber = null;
  rmSync(testDir, { recursive: true, force: true });
});

describe('claude transcript stream in a fresh server process (PAN-6467)', () => {
  it('delivers an append made after the first event while the first subagent listing is still running (PAN-6467)', async () => {
    const sessionFile = join(testDir, 'session.jsonl');
    writeFileSync(
      sessionFile,
      userRecord('u-1', '2026-12-05T22:29:00.000Z', 'before reload')
        + userRecord('u-2', '2026-12-05T22:29:10.000Z', 'still before reload'),
    );
    const subagentsDir = join(testDir, 'session', 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(join(subagentsDir, 'agent-a1.jsonl'), userRecord('s-1', '2026-12-05T22:28:00.000Z', 'subagent prompt'));
    writeFileSync(
      join(subagentsDir, 'agent-a1.meta.json'),
      JSON.stringify({ agentType: 'general-purpose', description: 'scan', toolUseId: 'toolu_a1', spawnDepth: 1 }),
    );

    const { streamClaudeTranscript } = await import('../claude-transcript-stream.js');
    const events: ConversationEvent[] = [];
    fiber = Effect.runFork(
      streamClaudeTranscript(sessionFile, 'c-6467', null).pipe(
        Stream.runForEach((event) => Effect.sync(() => { events.push(event); })),
      ),
    );

    await vi.waitFor(() => expect(events.some((event) => event.kind === 'messages')).toBe(true), { timeout: 10_000 });
    expect(texts(events)).toEqual(['before reload', 'still before reload']);
    // The first subagent listing is stuck in the subagent read, as in a cold scan.
    await vi.waitFor(() => expect(mocks.sidechainReads).toEqual([join(subagentsDir, 'agent-a1.jsonl')]));

    appendFileSync(sessionFile, userRecord('u-3', '2026-12-05T22:30:27.000Z', 'after reload'));

    await vi.waitFor(() => expect(texts(events)).toContain('after reload'), { timeout: 10_000 });
    expect(events.some((event) => event.kind === 'subagents')).toBe(false);
  }, 30_000);
});
