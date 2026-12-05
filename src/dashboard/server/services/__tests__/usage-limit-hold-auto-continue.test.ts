/**
 * PAN-6057 WI-11: auto-continue for held conversations, per-entry cancel and
 * resume, the stale and 3-in-24-h guards, the persisted cancel, snooze until
 * reset, and the UAT fixture.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UsageLimitHoldEntry } from '@overdeck/contracts';
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';

const {
  _resetUsageLimitHoldForTests,
  _usageLimitHoldSavedForTests,
  _usageLimitResumeRunDoneForTests,
  getUsageLimitHoldSnapshot,
  resumeHoldEntryNow,
  scanUsageLimitHolds,
  setHoldAutoContinue,
  startDueAutoResumes,
} = await import('../usage-limit-hold.js');
const { USAGE_LIMIT_RESUME_MESSAGE } = await import('../../../../lib/usage-limit-hold.js');
const { _resetUsageLimitHoldFixtureForTests, emptyHoldMemory, holdStatePath, USAGE_LIMIT_HOLD_FIXTURE_ENV } = await import('../usage-limit-hold-store.js');
type UsageLimitHoldDeps = import('../usage-limit-hold.js').UsageLimitHoldDeps;
type TranscriptLimit = import('../usage-limit-hold.js').TranscriptLimit;

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const RESET = '2026-12-05T13:00:00.000Z';

function conversation(name: string, overrides: Partial<LegacyConversation> = {}): LegacyConversation {
  return { name, tmuxSession: `conv-${name}`, title: null, issueId: null, laneKey: null, harness: 'codex', model: null, ...overrides } as LegacyConversation;
}

function limit(errorAt: string, resetsAt: string | null): TranscriptLimit {
  return { resetsAt, window: 'five_hour', source: 'rollout-rate-limits', errorAt, message: "You've hit your usage limit." };
}

interface World {
  conversations: LegacyConversation[];
  transcripts: Map<string, TranscriptLimit | null>;
  deliveries: string[];
  autoContinue: boolean;
  snoozeLimited: boolean;
  snoozes: Array<[string, string]>;
  refuseDelivery: boolean;
  /** Delivery that may have typed the text: the entry fails and is not re-sent. */
  unknownDelivery: boolean;
}

let world: World;
let home: string;
const originalHome = process.env['OVERDECK_HOME'];

function deps(persistent = false): Partial<UsageLimitHoldDeps> {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    listLiveAgents: async () => [],
    listLiveConversations: async () => world.conversations,
    readPane: async () => '❯ ',
    readAgentTranscriptLimit: async () => null,
    readConversationTranscriptLimit: async (conv) => world.transcripts.get(conv.name) ?? null,
    readSnapshot: () => null,
    autoContinueConversations: () => world.autoContinue,
    notifyNewHold: async () => {},
    snoozeLimited: () => world.snoozeLimited,
    snoozeConversation: (name, until) => void world.snoozes.push([name, until]),
    ...(persistent ? {} : { loadMemory: async () => emptyHoldMemory(), saveMemory: async () => {} }),
    isFrozen: () => false,
    pressureBand: async () => 'ok',
    issuePaused: () => false,
    scheduledHeadStatus: () => null,
    deliverToConversation: async (name, text) => {
      world.deliveries.push(`${name}:${text}`);
      if (world.unknownDelivery) return { ok: false, knownNotDelivered: false, error: 'not confirmed' };
      return world.refuseDelivery
        ? { ok: false, knownNotDelivered: true, error: 'permission-pending' }
        : { ok: true, knownNotDelivered: false };
    },
  };
}

function entry(id: string) {
  return getUsageLimitHoldSnapshot().entries.find((candidate) => candidate.id === id);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  home = mkdtempSync(join(tmpdir(), 'pan-6057-hold-'));
  process.env['OVERDECK_HOME'] = home;
  world = { conversations: [], transcripts: new Map(), deliveries: [], autoContinue: true, snoozeLimited: false, snoozes: [], refuseDelivery: false, unknownDelivery: false };
  _resetUsageLimitHoldForTests(deps());
});

afterEach(() => {
  _resetUsageLimitHoldForTests();
  _resetUsageLimitHoldFixtureForTests();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  if (originalHome === undefined) delete process.env['OVERDECK_HOME'];
  else process.env['OVERDECK_HOME'] = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('usage-limit hold auto-continue (PAN-6057)', () => {
  it('auto-resumes a held conversation at its reset plus a minute when auto_continue is on (hold-auto-continue.ac1)', async () => {
    world.conversations = [conversation('a')];
    world.transcripts.set('a', limit('2026-12-05T11:59:00.000Z', RESET));
    await scanUsageLimitHolds();
    expect(entry('a')).toMatchObject({ resumeMode: 'auto' });

    await vi.advanceTimersByTimeAsync(Date.parse(RESET) - NOW + 59_000);
    expect(startDueAutoResumes()).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(startDueAutoResumes()).toEqual({ started: true, count: 1 });
    await _usageLimitResumeRunDoneForTests();
    expect(world.deliveries).toEqual([`a:${USAGE_LIMIT_RESUME_MESSAGE}`]);
  });

  it('drops a message-owed transcript entry once its limit record is gone (review: message-owed)', async () => {
    world.conversations = [conversation('a')];
    world.transcripts.set('a', limit('2026-12-05T11:59:00.000Z', RESET));
    await scanUsageLimitHolds();
    world.refuseDelivery = true;
    await vi.advanceTimersByTimeAsync(Date.parse(RESET) - NOW + 60_000);
    expect(startDueAutoResumes()).toEqual({ started: true, count: 1 });
    await _usageLimitResumeRunDoneForTests();
    expect(entry('a')).toMatchObject({ state: 'message-owed' });

    world.transcripts.set('a', null); // The operator's own message moved the session on.
    await scanUsageLimitHolds();
    expect(entry('a')).toBeUndefined();
  });

  it('keeps conversations operator-resumed when auto_continue is off', async () => {
    world.autoContinue = false;
    world.conversations = [conversation('a')];
    world.transcripts.set('a', limit('2026-12-05T11:59:00.000Z', RESET));
    await scanUsageLimitHolds();
    expect(entry('a')).toMatchObject({ resumeMode: 'operator' });
  });

  it('cancels one entry, refuses unknown ids, and resumes one entry now (hold-auto-continue.ac2)', async () => {
    world.conversations = [conversation('a'), conversation('b')];
    world.transcripts.set('a', limit('2026-12-05T11:59:00.000Z', RESET));
    world.transcripts.set('b', limit('2026-12-05T11:58:00.000Z', RESET));
    await scanUsageLimitHolds();

    expect(setHoldAutoContinue('a', false)).toBe(true);
    expect(entry('a')).toMatchObject({ resumeMode: 'operator', autoContinueCancelled: true });
    expect(setHoldAutoContinue('nope', false)).toBe(false);
    expect(resumeHoldEntryNow('nope')).toEqual({ started: false, reason: 'unknown' });

    await vi.advanceTimersByTimeAsync(Date.parse(RESET) - NOW + 60_000);
    await scanUsageLimitHolds();
    expect(startDueAutoResumes()).toEqual({ started: true, count: 1 });
    await _usageLimitResumeRunDoneForTests();
    expect(world.deliveries).toEqual([`b:${USAGE_LIMIT_RESUME_MESSAGE}`]);
    expect(entry('a')).toMatchObject({ autoContinueCancelled: true });

    expect(resumeHoldEntryNow('a')).toEqual({ started: true, count: 1 });
    await _usageLimitResumeRunDoneForTests();
    expect(world.deliveries).toEqual([`b:${USAGE_LIMIT_RESUME_MESSAGE}`, `a:${USAGE_LIMIT_RESUME_MESSAGE}`]);
  });

  it('turns auto-continue back on', async () => {
    world.conversations = [conversation('a')];
    world.transcripts.set('a', limit('2026-12-05T11:59:00.000Z', RESET));
    await scanUsageLimitHolds();
    setHoldAutoContinue('a', false);
    setHoldAutoContinue('a', true);
    expect(entry('a')?.resumeMode).toBe('auto');
    expect(entry('a')?.autoContinueCancelled).toBeUndefined();
  });

  it('makes an entry first seen 45 minutes after its reset operator-resumed (stale guard, hold-auto-continue.ac3)', async () => {
    world.conversations = [conversation('old')];
    world.transcripts.set('old', limit('2026-12-05T10:00:00.000Z', new Date(NOW - 45 * 60_000).toISOString()));
    await scanUsageLimitHolds();
    expect(entry('old')).toMatchObject({ resumeMode: 'operator' });
    expect(startDueAutoResumes()).toBeNull();
  });

  it('falls back to operator after three automatic resumes of one session in 24 h (hold-auto-continue.ac3)', async () => {
    world.conversations = [conversation('loop')];
    for (let round = 1; round <= 3; round += 1) {
      const now = Date.now();
      world.transcripts.set('loop', limit(new Date(now).toISOString(), new Date(now + 10 * 60_000).toISOString()));
      await scanUsageLimitHolds();
      expect(entry('loop')?.resumeMode).toBe('auto');
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      expect(startDueAutoResumes()).toEqual({ started: true, count: 1 });
      await _usageLimitResumeRunDoneForTests();
    }
    expect(world.deliveries).toHaveLength(3);
    const now = Date.now();
    world.transcripts.set('loop', limit(new Date(now).toISOString(), new Date(now + 10 * 60_000).toISOString()));
    await scanUsageLimitHolds();
    expect(entry('loop')?.resumeMode).toBe('operator');
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(startDueAutoResumes()).toBeNull();
  });

  it('keeps a cancellation across a dashboard restart (hold-auto-continue.ac4)', async () => {
    _resetUsageLimitHoldForTests(deps(true));
    world.conversations = [conversation('a')];
    world.transcripts.set('a', limit('2026-12-05T11:59:00.000Z', RESET));
    await scanUsageLimitHolds();
    setHoldAutoContinue('a', false);
    await vi.waitFor(() => expect(existsSync(holdStatePath())).toBe(true));

    _resetUsageLimitHoldForTests(deps(true));
    await scanUsageLimitHolds();
    expect(entry('a')).toMatchObject({ autoContinueCancelled: true, resumeMode: 'operator' });
  });

  it('snoozes a new conversation entry until its reset once when snooze_limited is on (hold-auto-continue.ac5)', async () => {
    world.snoozeLimited = true;
    world.conversations = [conversation('a'), conversation('unknown')];
    world.transcripts.set('a', limit('2026-12-05T11:59:00.000Z', RESET));
    world.transcripts.set('unknown', limit('2026-12-05T11:59:00.000Z', null));
    await scanUsageLimitHolds();
    await scanUsageLimitHolds();
    expect(world.snoozes).toEqual([['a', RESET]]);
  });

  it('lists the fixture entries and answers per-entry actions without acting in fixture mode', async () => {
    const fixture: UsageLimitHoldEntry[] = [{
      id: 'fixture-conv', kind: 'conversation', session: 'conv-fixture-conv', label: 'Fixture', issueId: null, role: null,
      resumeMode: 'auto', window: 'session', headline: 'Codex usage limit reached', resetsAt: RESET, resetsAtText: null,
      resetSource: 'rollout-rate-limits', since: new Date(NOW).toISOString(), state: 'blocked', detection: 'transcript',
      provider: 'codex', variant: 'workspace-cap',
    }];
    const path = join(home, 'hold-fixture.json');
    writeFileSync(path, JSON.stringify(fixture));
    vi.stubEnv(USAGE_LIMIT_HOLD_FIXTURE_ENV, path);
    getUsageLimitHoldSnapshot();
    await vi.waitFor(() => expect(getUsageLimitHoldSnapshot().entries).toEqual(fixture));
    expect(setHoldAutoContinue('fixture-conv', false)).toBe(true);
    expect(resumeHoldEntryNow('fixture-conv')).toEqual({ started: true, count: 1 });
    expect(world.deliveries).toEqual([]);
  });

  it('stops the message-owed retries when the operator cancels after a refused delivery (security review 1)', async () => {
    world.conversations = [conversation('a')];
    world.transcripts.set('a', limit('2026-12-05T11:59:00.000Z', RESET));
    await scanUsageLimitHolds();
    world.refuseDelivery = true;
    await vi.advanceTimersByTimeAsync(Date.parse(RESET) - NOW + 60_000);
    expect(startDueAutoResumes()).toEqual({ started: true, count: 1 });
    await _usageLimitResumeRunDoneForTests();
    expect(entry('a')).toMatchObject({ state: 'message-owed' });

    expect(setHoldAutoContinue('a', false)).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await scanUsageLimitHolds();
    expect(startDueAutoResumes()).toBeNull();
    expect(world.deliveries).toHaveLength(1);
  });

  it('skips an entry cancelled after its automatic run was collected (security review 1)', async () => {
    world.conversations = [conversation('a')];
    world.transcripts.set('a', limit('2026-12-05T11:59:00.000Z', RESET));
    await scanUsageLimitHolds();
    await vi.advanceTimersByTimeAsync(Date.parse(RESET) - NOW + 60_000);
    expect(startDueAutoResumes()).toEqual({ started: true, count: 1 });
    setHoldAutoContinue('a', false); // Before the run reaches the entry.
    await _usageLimitResumeRunDoneForTests();
    expect(world.deliveries).toEqual([]);
    expect(getUsageLimitHoldSnapshot().run?.results).toEqual([{ id: 'a', outcome: 'skipped', reason: 'auto-continue is off for this entry' }]);
  });

  it('keeps the 3-in-24-h cap across a dashboard restart (security review 4)', async () => {
    _resetUsageLimitHoldForTests(deps(true));
    world.conversations = [conversation('loop')];
    for (let round = 1; round <= 3; round += 1) {
      const now = Date.now();
      world.transcripts.set('loop', limit(new Date(now).toISOString(), new Date(now + 10 * 60_000).toISOString()));
      await scanUsageLimitHolds();
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      expect(startDueAutoResumes()).toEqual({ started: true, count: 1 });
      await _usageLimitResumeRunDoneForTests();
    }
    await _usageLimitHoldSavedForTests();
    expect(existsSync(holdStatePath())).toBe(true);

    _resetUsageLimitHoldForTests(deps(true));
    const now = Date.now();
    world.transcripts.set('loop', limit(new Date(now).toISOString(), new Date(now + 10 * 60_000).toISOString()));
    await scanUsageLimitHolds();
    expect(entry('loop')?.resumeMode).toBe('operator');
  });

  it('does not try the same reset again after a dashboard restart (security review 4)', async () => {
    _resetUsageLimitHoldForTests(deps(true));
    world.unknownDelivery = true;
    world.conversations = [conversation('a')];
    world.transcripts.set('a', limit('2026-12-05T11:59:00.000Z', RESET));
    await scanUsageLimitHolds();
    await vi.advanceTimersByTimeAsync(Date.parse(RESET) - NOW + 60_000);
    expect(startDueAutoResumes()).toEqual({ started: true, count: 1 });
    await _usageLimitResumeRunDoneForTests();
    expect(world.deliveries).toHaveLength(1);
    await _usageLimitHoldSavedForTests();

    _resetUsageLimitHoldForTests(deps(true));
    await scanUsageLimitHolds();
    expect(entry('a')).toMatchObject({ state: 'blocked', resumeMode: 'auto' });
    expect(startDueAutoResumes()).toBeNull();
    expect(world.deliveries).toHaveLength(1);
  });
});
