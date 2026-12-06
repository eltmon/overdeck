/** PAN-6057 WI-31: compact-and-send, with fake timers. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COMPACT_COMMAND,
  COMPACT_POLL_MS,
  COMPACT_TIMEOUT_MS,
  startCompactAndSend,
  type CompactAndSendDeps,
} from '../conversation-compact-send.js';
import type { LegacyConversation } from '../conversations.js';

function world(harness: string | null = 'claude-code', overrides: Partial<LegacyConversation> = {}) {
  const sent: string[] = [];
  const timeouts: string[] = [];
  const undelivered: Array<[string, string]> = [];
  let refuseMessage = false;
  let offset = 100;
  let polls = 0;
  let moveAfterPolls: number | null = 3;
  const conv = { name: 'big', tmuxSession: 'conv-big', title: 'Big', status: 'active', harness, ...overrides } as LegacyConversation;
  const deps: CompactAndSendDeps = {
    getConversation: (name) => (name === 'big' ? conv : null),
    isWorking: async () => false,
    boundaryOffset: async () => {
      if (sent.includes(COMPACT_COMMAND)) {
        polls += 1;
        if (moveAfterPolls !== null && polls > moveAfterPolls) offset = 5_000;
      }
      return offset;
    },
    sendMessage: async (_name, text) => {
      sent.push(text);
      return refuseMessage && text !== COMPACT_COMMAND ? { ok: false, error: 'permission-pending' } : { ok: true };
    },
    recordTimeout: (_conv, reason) => void timeouts.push(reason),
    recordUndelivered: (_conv, message, error) => void undelivered.push([message, error]),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
  return { deps, sent, timeouts, undelivered, setNeverMoves: () => { moveAfterPolls = null; }, setRefuseMessage: () => { refuseMessage = true; } };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-05T12:00:00.000Z'));
});
afterEach(() => vi.useRealTimers());

describe('startCompactAndSend (PAN-6057)', () => {
  it('records the message text when the message cannot be delivered after compaction (review)', async () => {
    const { deps, undelivered, setRefuseMessage } = world();
    setRefuseMessage();
    const result = await startCompactAndSend('big', { message: 'next step' }, deps);
    await vi.advanceTimersByTimeAsync(10 * COMPACT_POLL_MS);
    await result.done;
    expect(undelivered).toEqual([['next step', 'permission-pending']]);
  });

  it('records nothing undelivered when the message is sent', async () => {
    const { deps, undelivered } = world();
    const result = await startCompactAndSend('big', { message: 'next step' }, deps);
    await vi.advanceTimersByTimeAsync(10 * COMPACT_POLL_MS);
    await result.done;
    expect(undelivered).toEqual([]);
  });

  it('answers 202 and sends /compact before the message (compact-send-door.ac1)', async () => {
    const { deps, sent } = world();
    const result = await startCompactAndSend('big', { message: 'next step' }, deps);
    expect(result.status).toBe(202);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([COMPACT_COMMAND]);
    await vi.advanceTimersByTimeAsync(10 * COMPACT_POLL_MS);
    await result.done;
    expect(sent).toEqual([COMPACT_COMMAND, 'next step']);
  });

  it('sends the message once, only after the boundary moves (compact-send-door.ac2)', async () => {
    const { deps, sent, timeouts } = world();
    const result = await startCompactAndSend('big', { message: 'next step' }, deps);
    await vi.advanceTimersByTimeAsync(3 * COMPACT_POLL_MS);
    expect(sent).toEqual([COMPACT_COMMAND]);
    await vi.advanceTimersByTimeAsync(COMPACT_POLL_MS);
    await result.done;
    expect(sent).toEqual([COMPACT_COMMAND, 'next step']);
    expect(timeouts).toEqual([]);
  });

  it('sends the message after 10 minutes and records the timeout when compaction never finishes (compact-send-door.ac3)', async () => {
    const { deps, sent, timeouts, setNeverMoves } = world();
    setNeverMoves();
    const result = await startCompactAndSend('big', { message: 'next step' }, deps);
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS - COMPACT_POLL_MS);
    expect(sent).toEqual([COMPACT_COMMAND]);
    await vi.advanceTimersByTimeAsync(2 * COMPACT_POLL_MS);
    await result.done;
    expect(sent).toEqual([COMPACT_COMMAND, 'next step']);
    expect(timeouts).toEqual(['compaction did not finish within 10 minutes']);
  });

  it('refuses other harnesses with 400 and sends nothing (compact-send-door.ac4)', async () => {
    const { deps, sent } = world('codex');
    const result = await startCompactAndSend('big', { message: 'hi' }, deps);
    expect(result.status).toBe(400);
    expect(result.done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    expect(sent).toEqual([]);
  });

  it('refuses an unknown, ended or working conversation and an empty message', async () => {
    const { deps } = world();
    expect((await startCompactAndSend('nope', { message: 'hi' }, deps)).status).toBe(404);
    expect((await startCompactAndSend('big', { message: '  ' }, deps)).status).toBe(400);
    expect((await startCompactAndSend('big', { message: 'hi' }, world('claude-code', { status: 'ended' } as Partial<LegacyConversation>).deps)).status).toBe(422);
    expect((await startCompactAndSend('big', { message: 'hi' }, { ...deps, isWorking: async () => true })).status).toBe(409);
  });
});
