/** PAN-8320 WI-1: whether a turn of a simple thing runs, also after the computer restarted in the middle of one. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';

const host = vi.hoisted(() => ({
  transcript: null as string | null, turnEnded: true, alive: false, asked: [] as string[], work: { isWorking: false, isKnown: true },
}));
vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({ resolveSessionFile: async () => host.transcript }));
vi.mock('../conversation/activity-summary.js', () => ({ summarizeConversationActivity: async () => ({ turnEnded: host.turnEnded }) }));
vi.mock('../../../../lib/overdeck/conversation-liveness.js', () => ({
  conversationSessionAlive: async (name: string) => { host.asked.push(name); return host.alive; },
}));
vi.mock('../../../../lib/overdeck/conversation-working.js', () => ({ readConversationWork: async () => host.work }));

const { turnRuns } = await import('../thing-turn.js');

const ROOT = mkdtempSync(join(tmpdir(), 'pan-8320-turn-'));
const TRANSCRIPT = join(ROOT, 'session.jsonl');
writeFileSync(TRANSCRIPT, '{}\n');
const NOW = Date.parse('2026-12-31T10:00:00.000Z');
const LIVE = new Set(['conv-game']);
const NONE = new Set<string>();

const conv = (fields: Partial<LegacyConversation> = {}) => ({
  name: 'game', tmuxSession: 'conv-game', harness: 'claude-code', status: 'active', spawnError: null,
  createdAt: new Date(NOW - 60_000).toISOString(), ...fields,
}) as LegacyConversation;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  Object.assign(host, { transcript: TRANSCRIPT, turnEnded: true, alive: false, asked: [], work: { isWorking: false, isKnown: true } });
});
afterEach(() => vi.useRealTimers());
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe('turnRuns', () => {
  it('follows the transcript and the session while the session lives', async () => {
    host.alive = true;
    expect(await turnRuns(conv(), LIVE)).toBe(false);
    host.turnEnded = false;
    expect(await turnRuns(conv(), LIVE)).toBe(true);
    Object.assign(host, { turnEnded: true, work: { isWorking: true, isKnown: true } });
    expect(await turnRuns(conv(), LIVE)).toBe(true);
  });

  it('says no after a restart in the middle of a turn, also one minute after the start', async () => {
    host.turnEnded = false;
    expect(await turnRuns(conv(), NONE)).toBe(false);
  });

  it('says yes for a conversation that starts just now, and not for ever', async () => {
    host.transcript = null;
    expect(await turnRuns(conv(), NONE)).toBe(true);
    host.transcript = join(ROOT, 'not-written-yet.jsonl');
    expect(await turnRuns(conv(), NONE)).toBe(true);
    expect(await turnRuns(conv({ createdAt: new Date(NOW - 10 * 60_000).toISOString() }), NONE)).toBe(false);
  });

  it.each<[string, Partial<LegacyConversation>]>([
    ['has ended', { status: 'ended' }],
    ['could not start', { spawnError: 'no program' }],
  ])('says no without a session when the conversation %s', async (_what, fields) => {
    host.transcript = null;
    expect(await turnRuns(conv(fields), NONE)).toBe(false);
  });

  it('asks for the one session when nobody knows the list', async () => {
    Object.assign(host, { turnEnded: false, alive: true });
    expect(await turnRuns(conv(), null)).toBe(true);
    expect(host.asked).toEqual(['conv-game']);
    host.alive = false;
    expect(await turnRuns(conv(), null)).toBe(false);
  });
});
