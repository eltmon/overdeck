import { describe, expect, it } from 'vitest';
import type { SessionNode } from '@overdeck/contracts';
import { sessionActivityWords, type SessionActivityFacts } from './sessionActivityWords';
import { SESSION_ENDED_FALLBACK, type SessionOutcome } from './sessionOutcome';

type Node = Parameters<typeof sessionActivityWords>[0];
const outcome = (kind: SessionOutcome['kind'], label: string): SessionOutcome => ({ kind, label, detail: '', tone: kind === 'ended-unexpectedly' ? 'attention' : 'quiet' });
const idle = (type: SessionNode['type'], extra: Partial<Node> = {}): Node => ({ type, presence: 'idle', ...extra });

describe('sessionActivityWords (PAN-7454)', () => {
  it.each<[string, Node, Partial<SessionActivityFacts>, string, string]>([
    ['ended, outcome not loaded', { type: 'work', presence: 'ended' }, {}, 'ended', 'quiet'],
    ['ended, no known outcome', { type: 'work', presence: 'ended' }, { outcome: SESSION_ENDED_FALLBACK }, 'ended', 'quiet'],
    ['ended unexpectedly', { type: 'work', presence: 'ended' }, { outcome: outcome('ended-unexpectedly', 'Ended unexpectedly') }, 'ended unexpectedly', 'attention'],
    ['ended with an outcome', { type: 'planning', presence: 'ended' }, { outcome: outcome('plan-finalized', 'Plan finalized') }, 'ended · plan finalized', 'quiet'],
    ['ended, with a stale question and activity', { type: 'work', presence: 'ended', awaitingInput: true }, { activity: 'working' }, 'ended', 'quiet'],
    ['its connection to Claude broke', idle('work'), { connectionBreak: { state: 'continuing' }, activity: 'waiting' }, 'Connection to Claude broke, goes on by itself', 'waiting'],
    ['its connection keeps breaking', idle('work'), { connectionBreak: { state: 'gave-up' } }, 'Connection to Claude keeps breaking, send a message to try again', 'attention'],
    ['ended after its connection broke', { type: 'work', presence: 'ended' }, { connectionBreak: { state: 'continuing' } }, 'ended', 'quiet'],
    ['asks something', { type: 'work', presence: 'active', awaitingInput: true }, {}, 'waiting for you', 'waiting'],
    ['its harness reports a wait', { type: 'work', presence: 'active' }, { activity: 'waiting' }, 'waiting for you', 'waiting'],
    ['suspended', { type: 'work', presence: 'suspended' }, {}, 'paused', 'waiting'],
    ['active', { type: 'review', presence: 'active' }, {}, 'working', 'live'],
    ['idle pane, tool in flight', idle('work'), { activity: 'working' }, 'working', 'live'],
    ['idle pane, model thinking', idle('work'), { activity: 'thinking' }, 'working', 'live'],
    ['idle Review with a running command', idle('review', { runningBackgroundTaskCount: 1 }), { prReviewState: 'approved' }, 'waiting for its tests', 'live'],
    ['idle reviewer with a running command', idle('reviewer', { runningBackgroundTaskCount: 2 }), {}, 'waiting for its tests', 'live'],
    ['idle Test with a running command', idle('test', { runningBackgroundTaskCount: 1 }), {}, 'waiting for its tests', 'live'],
    ['idle work agent with a running command', idle('work', { runningBackgroundTaskCount: 1 }), {}, 'waiting for a command it started', 'live'],
    ['idle Review, approved', idle('review', { runningBackgroundTaskCount: 0 }), { prReviewState: 'approved' }, 'approved', 'quiet'],
    ['idle Review, changes requested', idle('review'), { prReviewState: 'changes-requested' }, 'changes requested', 'quiet'],
    ['idle work agent of an approved PR', idle('work'), { prReviewState: 'approved' }, 'idle', 'quiet'],
    ['idle', idle('review'), { activity: 'stopped' }, 'idle', 'quiet'],
  ])('%s', (_label, node, facts, text, tone) => {
    expect(sessionActivityWords(node, { outcome: null, ...facts })).toEqual({ text, tone });
  });
});
