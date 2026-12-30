/**
 * PAN-5805: a new conversation's panel leaves "Starting…" on the SessionStart
 * hook's runtime event, without waiting for the conversation list.
 */
import { describe, expect, it } from 'vitest';

import { conversationListPollMs, isStarting, isWithinSpawnWindow, sessionStartedFromHook, SPAWN_PLACEHOLDER_MAX_AGE_MS } from './sessionStartSignal';

const CREATED_AT = '2026-12-02T00:24:12.538Z';
const CREATED_MS = Date.parse(CREATED_AT);
const NOW = CREATED_MS + 13_000;

const starting = { sessionAlive: false, endedAt: null, createdAt: CREATED_AT, spawnError: null, forkStatus: null };
// The hook stamps `date -Iseconds`: whole seconds, local offset.
const hook = (lastActivity: string, activity = 'idle') => ({ activity, lastActivity });

describe('sessionStartedFromHook', () => {
  it('marks a starting conversation live once its SessionStart hook is seen', () => {
    expect(sessionStartedFromHook(starting, hook('2026-12-01T19:24:25-05:00'), NOW)).toBe(true);
  });

  it('accepts a hook in the same whole second as the row creation', () => {
    expect(sessionStartedFromHook(starting, hook('2026-12-01T19:24:12-05:00'), NOW)).toBe(true);
  });

  it('ignores a hook event from before the row was created', () => {
    expect(sessionStartedFromHook(starting, hook('2026-12-01T19:24:11-05:00'), NOW)).toBe(false);
  });

  it('ignores a runtime that stopped', () => {
    expect(sessionStartedFromHook(starting, hook('2026-12-01T19:24:25-05:00', 'stopped'), NOW)).toBe(false);
  });

  it('ignores a missing runtime', () => {
    expect(sessionStartedFromHook(starting, undefined, NOW)).toBe(false);
  });

  it('leaves the list authoritative outside the spawn window', () => {
    const later = CREATED_MS + SPAWN_PLACEHOLDER_MAX_AGE_MS;
    expect(sessionStartedFromHook(starting, hook('2026-12-01T19:30:00-05:00'), later)).toBe(false);
  });

  it('never overrides an ended, failed or forking row', () => {
    const live = hook('2026-12-01T19:24:25-05:00');
    expect(sessionStartedFromHook({ ...starting, endedAt: '2026-12-02T00:25:00.000Z' }, live, NOW)).toBe(false);
    expect(sessionStartedFromHook({ ...starting, spawnError: 'launch failed' }, live, NOW)).toBe(false);
    expect(sessionStartedFromHook({ ...starting, forkStatus: 'pending' }, live, NOW)).toBe(false);
  });

  it('has nothing to add when the list already says the session is alive', () => {
    expect(sessionStartedFromHook({ ...starting, sessionAlive: true }, hook('2026-12-01T19:24:25-05:00'), NOW)).toBe(false);
  });
});

describe('isWithinSpawnWindow', () => {
  it('is true only for rows younger than the spawn window', () => {
    expect(isWithinSpawnWindow(CREATED_AT, CREATED_MS + 1_000)).toBe(true);
    expect(isWithinSpawnWindow(CREATED_AT, CREATED_MS + SPAWN_PLACEHOLDER_MAX_AGE_MS)).toBe(false);
    expect(isWithinSpawnWindow(null, CREATED_MS)).toBe(false);
  });
});

describe('conversationListPollMs', () => {
  const interrupted = { ...starting, createdAt: '2026-11-30T00:00:00.000Z' };
  const live = { ...starting, sessionAlive: true };

  it('polls every second while a row is inside its spawn window', () => {
    expect(conversationListPollMs([live, starting], NOW)).toBe(1000);
  });

  it('does not speed up for interrupted rows outside the spawn window', () => {
    expect(conversationListPollMs([live, interrupted], NOW)).toBe(10000);
  });

  it('polls every 2 s while a fork is pending', () => {
    expect(conversationListPollMs([live, { ...interrupted, forkStatus: 'pending' }], NOW)).toBe(2000);
    expect(conversationListPollMs([{ ...interrupted, forkStatus: 'failed' }], NOW)).toBe(10000);
  });
});

describe('isStarting (PAN-8132)', () => {
  const later = CREATED_MS + SPAWN_PLACEHOLDER_MAX_AGE_MS;

  it('holds inside the spawn window, and beyond it only for a row that waits for setup or starts after it', () => {
    expect(isStarting(starting, NOW)).toBe(true);
    expect(isStarting(starting, later)).toBe(false);
    expect(isStarting({ ...starting, setupWait: { blocker: 'sign-in' } }, later)).toBe(true);
    expect(isStarting({ ...starting, startingAfterSetup: true }, later)).toBe(true);
  });

  it('sees the hook of a session that started long after its row', () => {
    expect(sessionStartedFromHook({ ...starting, startingAfterSetup: true }, hook('2026-12-01T19:40:00-05:00'), later)).toBe(true);
  });

  it('polls fast for the start, not for the wait', () => {
    expect(conversationListPollMs([{ ...starting, startingAfterSetup: true }], later)).toBe(1000);
    expect(conversationListPollMs([{ ...starting, setupWait: { blocker: 'sign-in' } }], later)).toBe(10_000);
  });
});
