/**
 * PAN-6057 WI-10: the usage-limit hold holds every detected harness — Codex
 * and ACP from the transcript, Kimi Code from the pane text, Claude Code
 * from the transcript when no menu is on screen — keyed by the limit record.
 */
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyHoldMemory } from '../usage-limit-hold-store.js';

import type { PlanUsageSnapshot } from '@overdeck/contracts';
import { readUsageLimitFromTranscript } from '../../../../lib/overdeck/conversation-usage-limit.js';
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';

const {
  _resetUsageLimitHoldForTests,
  _usageLimitResumeRunDoneForTests,
  getUsageLimitHoldSnapshot,
  scanUsageLimitHolds,
  startDueAutoResumes,
  startUsageLimitResumeAll,
} = await import('../usage-limit-hold.js');
const { USAGE_LIMIT_RESUME_MESSAGE } = await import('../../../../lib/usage-limit-hold.js');
const { holdNotificationMessage, isSetAside, notifyNewHold } = await import('../usage-limit-hold-sources.js');
type UsageLimitHoldEntry = import('@overdeck/contracts').UsageLimitHoldEntry;
type UsageLimitHoldDeps = import('../usage-limit-hold.js').UsageLimitHoldDeps;
type LiveHoldAgent = import('../usage-limit-hold.js').LiveHoldAgent;
type TranscriptLimit = import('../usage-limit-hold.js').TranscriptLimit;

const FIXTURE = fileURLToPath(new URL('../../../../lib/overdeck/__tests__/fixtures/codex-usage-limit-rollout.jsonl', import.meta.url));
const NOW = Date.parse('2026-09-02T14:00:00.000Z');
const ROLLOUT_RESET = new Date(1788374899 * 1000).toISOString();

const MENU = [
  "You've hit your weekly limit · resets Dec 6, 8pm (America/New_York)",
  'What do you want to do?',
  '❯ 1. Stop and wait for limit to reset',
  '  2. Wait here, then continue automatically at Dec 6, 8pm',
  '  3. Switch to usage credits',
  'Enter to confirm · Esc to cancel',
].join('\n');

function conversation(name: string, harness: string | null, overrides: Partial<LegacyConversation> = {}): LegacyConversation {
  return { name, tmuxSession: `conv-${name}`, title: null, issueId: null, laneKey: null, harness, model: null, ...overrides } as LegacyConversation;
}

interface World {
  agents: LiveHoldAgent[];
  conversations: LegacyConversation[];
  screens: Map<string, string>;
  transcripts: Map<string, TranscriptLimit | null>;
  reads: string[];
  deliveries: string[];
  snapshot: PlanUsageSnapshot | null;
  notified: string[];
}

let world: World;

function deps(): Partial<UsageLimitHoldDeps> {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    listLiveAgents: async () => world.agents,
    listLiveConversations: async () => world.conversations,
    readPane: async (session) => {
      world.reads.push(session);
      return world.screens.get(session) ?? '❯ ';
    },
    readAgentTranscriptLimit: async (id) => world.transcripts.get(id) ?? null,
    readConversationTranscriptLimit: async (conv) => world.transcripts.get(conv.name) ?? null,
    readSnapshot: () => world.snapshot,
    autoContinueConversations: () => false,
    notifyNewHold: async (entry, key) => void world.notified.push(`${entry.session}:${key}`),
    snoozeLimited: () => false,
    loadMemory: async () => emptyHoldMemory(),
    saveMemory: async () => {},
    isFrozen: () => false,
    pressureBand: async () => 'ok',
    issuePaused: () => false,
    answerChoice: async () => ({ ok: true }),
    scheduledHeadStatus: () => null,
    sendScheduledNow: async () => 'sent',
    deliverToAgent: async (id, text) => {
      world.deliveries.push(`${id}:${text}`);
      return { ok: true, knownNotDelivered: false };
    },
    deliverToConversation: async (name, text) => {
      world.deliveries.push(`${name}:${text}`);
      return { ok: true, knownNotDelivered: false };
    },
  };
}

async function codexFixtureLimit(): Promise<TranscriptLimit> {
  const limit = await readUsageLimitFromTranscript(FIXTURE, 'codex');
  if (!limit) throw new Error('fixture has no usage limit');
  return limit;
}

function entries() {
  return getUsageLimitHoldSnapshot().entries;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  world = { agents: [], conversations: [], screens: new Map(), transcripts: new Map(), reads: [], deliveries: [], snapshot: null, notified: [] };
  _resetUsageLimitHoldForTests(deps());
});

afterEach(() => {
  _resetUsageLimitHoldForTests();
  vi.useRealTimers();
});

describe('usage-limit hold sources (PAN-6057)', () => {
  it('holds a Codex conversation from its rollout without reading the pane (hold-sources.ac1)', async () => {
    world.conversations = [conversation('spark', 'codex', { title: 'Spark run' })];
    world.transcripts.set('spark', await codexFixtureLimit());

    await scanUsageLimitHolds();

    expect(entries()).toHaveLength(1);
    expect(entries()[0]).toMatchObject({
      id: 'spark',
      kind: 'conversation',
      label: 'Spark run',
      detection: 'transcript',
      harness: 'codex',
      provider: 'codex',
      headline: 'Codex usage limit reached',
      window: 'session',
      resetsAt: ROLLOUT_RESET,
      resetSource: 'rollout-rate-limits',
      resetsAtText: null,
      variant: null,
      state: 'blocked',
    });
    expect(entries()[0]?.message).toContain('GPT-5.3-Codex-Spark');
    expect(world.reads).toEqual([]);
  });

  it('keeps the entry across scans and does not hold the resumed key again (hold-sources.ac2)', async () => {
    world.conversations = [conversation('spark', 'codex')];
    world.transcripts.set('spark', await codexFixtureLimit());
    await scanUsageLimitHolds();
    const first = entries()[0];
    await scanUsageLimitHolds();
    expect(entries()).toEqual([first]);

    expect(startUsageLimitResumeAll('operator')).toEqual({ started: true, count: 1 });
    await _usageLimitResumeRunDoneForTests();
    expect(world.deliveries).toEqual([`spark:${USAGE_LIMIT_RESUME_MESSAGE}`]);
    expect(entries()).toEqual([]);

    // The transcript still ends in the same failed turn: not held again.
    await scanUsageLimitHolds();
    expect(entries()).toEqual([]);
  });

  it('holds a new failure record of the same session as a new entry (hold-sources.ac3)', async () => {
    world.conversations = [conversation('spark', 'codex')];
    const limit = await codexFixtureLimit();
    world.transcripts.set('spark', limit);
    await scanUsageLimitHolds();
    startUsageLimitResumeAll('operator');
    await _usageLimitResumeRunDoneForTests();

    world.transcripts.set('spark', { ...limit, errorAt: '2026-09-02T14:05:00.000Z' });
    await scanUsageLimitHolds();
    expect(entries()).toHaveLength(1);
    expect(entries()[0]?.since).toBe(new Date(NOW).toISOString());
  });

  it('drops a blocked transcript entry once the transcript no longer ends in the limit', async () => {
    world.conversations = [conversation('spark', 'codex')];
    world.transcripts.set('spark', await codexFixtureLimit());
    await scanUsageLimitHolds();
    world.transcripts.set('spark', null);
    await scanUsageLimitHolds();
    expect(entries()).toEqual([]);
  });

  it('never auto-resumes an ACP limit with an unknown reset (hold-sources.ac4)', async () => {
    world.agents = [{ id: 'agent-pan-9', issueId: 'PAN-9', role: 'work', workspace: null, harness: 'opencode', model: 'glm-5' }];
    world.transcripts.set('agent-pan-9', {
      resetsAt: null,
      window: null,
      source: null,
      errorAt: '2026-09-02T13:59:00.000Z',
      message: '429 Too Many Requests',
    });
    await scanUsageLimitHolds();
    expect(entries()[0]).toMatchObject({ detection: 'transcript', provider: null, resetsAt: null, resumeMode: 'auto' });

    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(startDueAutoResumes()).toBeNull();
  });

  it('auto-resumes a Codex agent at the rollout reset plus a minute', async () => {
    world.agents = [{ id: 'agent-pan-8', issueId: 'PAN-8', role: 'work', workspace: null, harness: 'codex', model: 'gpt-5.3-codex-spark' }];
    world.transcripts.set('agent-pan-8', await codexFixtureLimit());
    await scanUsageLimitHolds();
    expect(startDueAutoResumes()).toBeNull();

    vi.setSystemTime(Date.parse(ROLLOUT_RESET) + 60_000);
    expect(startDueAutoResumes()).toEqual({ started: true, count: 1 });
    await _usageLimitResumeRunDoneForTests();
    expect(world.deliveries).toEqual([`agent-pan-8:${USAGE_LIMIT_RESUME_MESSAGE}`]);
  });

  it('holds a Kimi Code session from its pane text', async () => {
    const line = "Server: Error code: 403 - You've reached your 5-hour usage limit";
    world.conversations = [conversation('kimi', 'kimi-code')];
    world.screens.set('conv-kimi', `working\n${line}\n❯ `);
    await scanUsageLimitHolds();
    expect(entries()[0]).toMatchObject({
      detection: 'pane-text',
      harness: 'kimi-code',
      provider: null,
      headline: 'Usage limit reached',
      message: line,
      window: 'session',
      resetsAt: null,
    });
  });

  it('holds a Claude Code session from its transcript when no menu is on screen', async () => {
    world.conversations = [conversation('kimi-model', 'claude-code', { model: 'k3' })];
    world.transcripts.set('kimi-model', {
      resetsAt: null,
      window: 'seven_day',
      source: null,
      errorAt: '2026-09-02T13:50:00.000Z',
      message: "API Error: 403 You've reached your weekly (7-day) usage limit.",
    });
    await scanUsageLimitHolds();
    expect(entries()[0]).toMatchObject({ detection: 'transcript', window: 'weekly', provider: null });
    expect(world.reads).toEqual(['conv-kimi-model']);
  });

  it('takes the reset from an exhausted snapshot window before the message text', async () => {
    const snapshotReset = '2026-09-02T19:00:00.000Z';
    world.snapshot = {
      generatedAt: new Date(NOW).toISOString(),
      refreshMinutes: 5,
      claudePolling: true,
      providers: [
        {
          id: 'claude',
          name: 'Claude',
          plan: 'Max',
          planLong: null,
          manageUsageUrl: null,
          activeAccountKey: 'claude:native',
          accounts: [
            {
              key: 'claude:native', provider: 'claude', label: 'Claude Code sign-in', email: null, isNative: true, plan: 'Max',
              status: 'ok', error: null, stale: false, source: 'oauth', checkedAt: null, lastGoodAt: null, credits: null,
              breakdown: [], routingRank: null,
              windows: [{
                id: 'session', kind: 'session', label: '5-hour', shortLabel: '5h', usedPercent: 100,
                resetsAt: snapshotReset, windowMinutes: 300, modelScope: null, limitReached: true,
              }],
            },
          ],
        },
      ],
    };
    world.conversations = [conversation('opus', 'claude-code', { model: 'claude-opus-5-5' })];
    world.transcripts.set('opus', {
      resetsAt: '2026-09-02T18:01:00.000Z',
      window: null,
      source: 'message-text',
      errorAt: '2026-09-02T13:55:00.000Z',
      message: "You've hit your session limit · resets 2pm (America/New_York)",
    });
    await scanUsageLimitHolds();
    expect(entries()[0]).toMatchObject({ provider: 'claude', resetsAt: snapshotReset, resetSource: 'snapshot' });
  });

  it('does not open a transcript entry beside a pane-menu entry the hold already answered', async () => {
    world.conversations = [conversation('menu', 'claude-code')];
    world.screens.set('conv-menu', MENU);
    await scanUsageLimitHolds();
    expect(entries()[0]?.detection).toBeUndefined();

    // The answer fails to deliver the continue message (known not typed), so the entry waits as message-owed.
    _resetUsageLimitHoldForTests({
      ...deps(),
      deliverToConversation: async () => ({ ok: false, knownNotDelivered: true, error: 'busy' }),
    });
    await scanUsageLimitHolds();
    startUsageLimitResumeAll('operator');
    await vi.advanceTimersByTimeAsync(5_000);
    await _usageLimitResumeRunDoneForTests();
    expect(entries()[0]).toMatchObject({ state: 'message-owed' });

    world.screens.set('conv-menu', '❯ ');
    world.transcripts.set('menu', { resetsAt: null, window: null, source: null, errorAt: '2026-09-02T13:00:00.000Z' });
    await scanUsageLimitHolds();
    expect(entries()).toHaveLength(1);
    expect(entries()[0]).toMatchObject({ state: 'message-owed' });
    expect(entries()[0]?.detection).toBeUndefined();
  });

  // PAN-6057 WI-12
  it('notifies once per new hold, keyed by session and limit key (hold-notify.ac1, ac2)', async () => {
    world.conversations = [conversation('spark', 'codex')];
    world.transcripts.set('spark', await codexFixtureLimit());
    await scanUsageLimitHolds();
    await scanUsageLimitHolds();
    expect(world.notified).toEqual(['conv-spark:2026-09-02T13:58:53.815Z']);
  });
});

describe('isSetAside (security review)', () => {
  const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
  it('sets aside settled conversations and conversations snoozed until a later time', () => {
    expect(isSetAside({ settledAt: '2026-12-05T11:00:00.000Z', snoozedUntil: null }, NOW_MS)).toBe(true);
    expect(isSetAside({ settledAt: null, snoozedUntil: '2026-12-05T13:00:00.000Z' }, NOW_MS)).toBe(true);
  });

  it('keeps conversations with no triage, an ended snooze or no triage row', () => {
    expect(isSetAside({ settledAt: null, snoozedUntil: null }, NOW_MS)).toBe(false);
    expect(isSetAside({ settledAt: null, snoozedUntil: '2026-12-05T11:59:00.000Z' }, NOW_MS)).toBe(false);
    expect(isSetAside(undefined, NOW_MS)).toBe(false);
  });
});

describe('notifyNewHold (PAN-6057 WI-12)', () => {
  const entry: UsageLimitHoldEntry = {
    id: 'spark', kind: 'conversation', session: 'conv-spark', label: 'Spark run', issueId: null, role: null,
    resumeMode: 'auto', window: 'session', headline: 'Codex usage limit reached', resetsAt: null, resetsAtText: null,
    resetSource: null, since: '2026-09-02T14:00:00.000Z', state: 'blocked', detection: 'transcript', provider: 'codex',
  };

  function notifyDeps(notify: boolean, outcome: 'appended' | 'duplicate') {
    const calls = { entries: [] as Array<Record<string, unknown>>, tts: [] as Array<Record<string, unknown>> };
    return {
      calls,
      deps: {
        notify: () => notify,
        emitOnce: async (options: Record<string, unknown>) => { calls.entries.push(options); return outcome; },
        emitTts: (options: Record<string, unknown>) => { calls.tts.push(options); },
      } as unknown as Parameters<typeof notifyNewHold>[2],
    };
  }

  it('emits a warn entry with a desktop notification and a TTS line', async () => {
    const { calls, deps: d } = notifyDeps(true, 'appended');
    await notifyNewHold(entry, 'k1', d);
    expect(calls.entries).toEqual([{
      id: 'usage-limit-hit:conv-spark:k1',
      source: 'dashboard',
      level: 'warn',
      audience: 'feed',
      message: 'Spark run stopped on the Codex 5-hour usage limit; reset time unknown',
      link: '/conv/spark',
      desktop: true,
    }]);
    expect(calls.tts).toEqual([{ utterance: 'Spark run hit its usage limit', priority: 1, source: 'dashboard', eventType: 'usage-limit.hit' }]);
  });

  it('speaks nothing for a duplicate entry (hold-notify.ac2)', async () => {
    const { calls, deps: d } = notifyDeps(true, 'duplicate');
    await notifyNewHold(entry, 'k1', d);
    expect(calls.tts).toEqual([]);
  });

  it('emits without desktop or TTS when usage.notify is off (hold-notify.ac3)', async () => {
    const { calls, deps: d } = notifyDeps(false, 'appended');
    await notifyNewHold(entry, 'k1', d);
    expect(calls.entries[0]).toMatchObject({ desktop: false, level: 'warn' });
    expect(calls.tts).toEqual([]);
  });

  it('names Claude for a pane-menu entry and the reset clock when known', () => {
    const menu = { ...entry, detection: undefined, provider: undefined, window: 'weekly' as const, resetsAt: '2026-12-05T21:00:00.000Z' };
    expect(holdNotificationMessage(menu)).toMatch(/^Spark run stopped on the Claude weekly usage limit; resets \w{3} \d{1,2}:\d{2} [AP]M$/);
  });
});
