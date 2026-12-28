import { describe, expect, it } from 'vitest';
import type { CheckPlan } from '@overdeck/contracts';

import { decideRepository, highestPlan, USED_LATELY_MS, type RepositoryFacts, type WorkReason } from '../repository-priority.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-28T12:00:00Z');
/** Nobody opened, starred or used it, and its webhooks arrive. */
const decide = (over: Partial<RepositoryFacts> = {}) => decideRepository({
  work: new Set(), workNotKnown: false, hasOpenPullRequest: false, eventsArrive: true, onScreen: false, starred: false,
  lastUsedAtMs: null, lowData: false, lastSuccessAtMs: NOW - MINUTE, ...over,
}, NOW);
const work = (...reasons: WorkReason[]) => new Set(reasons);

describe('decideRepository (PAN-7680)', () => {
  it('is quiet with 6 hours when nothing speaks for it', () => {
    expect(decide()).toEqual({ kind: 'quiet', reason: 'none', everyMs: 6 * HOUR, dueAtMs: NOW - MINUTE + 6 * HOUR });
  });

  it.each(['agent', 'merge', 'batch', 'watched', 'waited-on'] as const)('%s wins over quiet, and over everything else', (reason) => {
    expect(decide({ work: work(reason) })).toMatchObject({ kind: 'work', reason });
    expect(decide({ work: work(reason), workNotKnown: true, hasOpenPullRequest: true, eventsArrive: false, onScreen: true, starred: true, lastUsedAtMs: NOW }))
      .toMatchObject({ kind: 'work', reason });
  });

  it('names the first of several reasons', () => {
    expect(decide({ work: work('waited-on', 'watched', 'merge') }).reason).toBe('merge');
  });

  it('counts an open pull request as work only without events', () => {
    expect(decide({ hasOpenPullRequest: true, eventsArrive: false })).toMatchObject({ kind: 'work', reason: 'open-pull-request' });
    expect(decide({ hasOpenPullRequest: true })).toMatchObject({ kind: 'quiet', reason: 'none' });
  });

  it('is work when a source of work could not be read', () => {
    expect(decide({ workNotKnown: true })).toMatchObject({ kind: 'work', reason: 'not-known' });
  });

  it('is regular, never quiet, when its events do not arrive', () => {
    expect(decide({ eventsArrive: false })).toMatchObject({ kind: 'regular', reason: 'no-events', everyMs: 30 * MINUTE });
  });

  it('takes the first reason of a page, a star and a use', () => {
    expect(decide({ onScreen: true, starred: true, lastUsedAtMs: NOW })).toMatchObject({ kind: 'open', reason: 'on-screen' });
    expect(decide({ starred: true, lastUsedAtMs: NOW, eventsArrive: false })).toMatchObject({ kind: 'regular', reason: 'starred' });
    expect(decide({ lastUsedAtMs: NOW, eventsArrive: false })).toMatchObject({ kind: 'regular', reason: 'used' });
  });

  it('counts a use for 7 days', () => {
    expect(decide({ lastUsedAtMs: NOW - USED_LATELY_MS + 1 }).reason).toBe('used');
    expect(decide({ lastUsedAtMs: NOW - USED_LATELY_MS }).kind).toBe('quiet');
  });

  it.each([
    ['work', { work: work('agent'), eventsArrive: false }, 1],
    ['work, low data', { work: work('agent'), eventsArrive: false, lowData: true }, 2],
    ['work with events', { work: work('agent') }, 15],
    ['work with events, low data', { work: work('agent'), lowData: true }, 15],
    ['open', { onScreen: true, eventsArrive: false }, 5],
    ['open, low data', { onScreen: true, eventsArrive: false, lowData: true }, 15],
    ['open with events', { onScreen: true }, 15],
    ['regular', { starred: true }, 30],
    ['quiet, low data', { lowData: true }, 360],
  ] as Array<[string, Partial<RepositoryFacts>, number]>)('the pace of %s', (_name, over, minutes) => {
    expect(decide(over).everyMs).toBe(minutes * MINUTE);
  });

  it('is due now when it was never read, else one pace after the last success', () => {
    expect(decide({ lastSuccessAtMs: null }).dueAtMs).toBe(NOW);
    expect(decide({ starred: true, lastSuccessAtMs: NOW - 45 * MINUTE }).dueAtMs).toBe(NOW - 15 * MINUTE);
  });
});

describe('highestPlan (PAN-7680)', () => {
  const plan = (kind: CheckPlan['kind'], minutes: number): CheckPlan => ({ kind, reason: 'none', everyMs: minutes * MINUTE });

  it('takes the highest kind, and of one kind the shorter pace', () => {
    expect(highestPlan([plan('quiet', 360), plan('open', 5), plan('work', 15), plan('regular', 30)])).toEqual(plan('work', 15));
    expect(highestPlan([plan('work', 15), plan('work', 1), plan('work', 2)])).toEqual(plan('work', 1));
  });

  it('is null for a project without a repository', () => {
    expect(highestPlan([])).toBeNull();
  });
});
