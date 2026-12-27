/**
 * Fixture tests for the stall sweeper patrol (PAN-3485 phase 2), observability-
 * only contract (operator directive 2026-08-05).
 *
 * The sweeper DETECTS parked work and emits recommendations (sweep.recommendation
 * events + activity-feed entries). It must never act: there are no action deps
 * to inject, and every feed entry carries the "Observability-only: no action
 * taken" trailer. These tests pin each orbit's recommendation, the cooldowns,
 * the exhaustion escalation, and the no-action-door source guard.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NOW = Date.parse('2026-08-02T14:00:00.000Z');
const HOUR = 60 * 60_000;

// getOverdeckHome() reads process.env.OVERDECK_HOME at call time — point it at
// a per-test temp dir instead of mocking paths.js (vi.mock factories hoist
// above module-scope initializers and TDZ-crash the import chain).
let home: string;
let savedHome: string | undefined;

import { feedSentence } from '@overdeck/contracts';
import {
  runStallSweeperPatrol,
  SWEEP_MAX_RECOMMENDATIONS_PER_ROW,
  type StallSweeperDeps,
} from '../stall-sweeper.js';
import { writeSweeperRowState, writeSweeperSignature } from '../stall-sweeper-state.js';
import type { ParkedRow } from '../../parked/resolver.js';

function parkedRow(overrides: Partial<ParkedRow>): ParkedRow {
  return {
    issueId: 'PAN-1',
    orbit: 'idle-running',
    parkedAt: new Date(NOW - 5 * HOUR).toISOString(),
    parkReason: 'test park reason',
    unparkCondition: 'test release condition',
    ...overrides,
  };
}

interface Harness {
  deps: StallSweeperDeps;
  calls: {
    events: { type: string; payload: Record<string, unknown> }[];
    activity: { level: string; issueId?: string; message: string }[];
  };
}

function harness(
  rows: ParkedRow[],
  opts: { liveAgents?: string[] } = {},
): Harness {
  const calls: Harness['calls'] = { events: [], activity: [] };
  const live = new Set(opts.liveAgents ?? []);
  const deps: StallSweeperDeps = {
    now: NOW,
    resolveRows: async () => rows,
    isAgentLive: (agentId) => live.has(agentId),
    emitActivity: (entry) => { calls.activity.push(entry); },
    emitEvent: (type, payload) => { calls.events.push({ type, payload }); },
  };
  return { deps, calls };
}

function recommendations(h: Harness): { type: string; payload: Record<string, unknown> }[] {
  return h.calls.events.filter((e) => e.type === 'sweep.recommendation');
}

beforeEach(() => {
  savedHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'sweeper-test-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

describe('runStallSweeperPatrol — per-orbit recommendations (observability-only)', () => {
  it('zombie-session: recommends reaping the zombie, never reaps', async () => {
    const h = harness([parkedRow({ orbit: 'zombie-session', details: { agentId: 'agent-pan-1' } })]);
    const actions = await runStallSweeperPatrol(h.deps);
    const recs = recommendations(h);
    expect(recs).toHaveLength(1);
    expect(String(recs[0]!.payload.recommendation)).toContain('reap zombie session agent-pan-1');
    expect(actions.join(' ')).toContain('recommended');
    expect(h.calls.activity[0]!.message).toContain('Observability-only: no action taken.');
  });

  it('idle-running: recommends a nudge, then stopping if nothing moves', async () => {
    const row = parkedRow({ orbit: 'idle-running', details: { agentId: 'agent-pan-1', idleMinutes: 7200 } });
    const h = harness([row], { liveAgents: ['agent-pan-1'] });
    await runStallSweeperPatrol(h.deps);
    let recs = recommendations(h);
    expect(recs).toHaveLength(1);
    expect(String(recs[0]!.payload.recommendation)).toContain('nudge agent-pan-1');

    // Second scan past the grace window with the agent still idle: recommend stopping.
    writeSweeperRowState('PAN-1', 'idle-running', {
      recommendationCount: 1,
      lastRecommendedAt: new Date(NOW - 2 * HOUR).toISOString(),
      episodeStartedAt: new Date(NOW - 5 * HOUR).toISOString(),
      });
    const h2 = harness([row], { liveAgents: ['agent-pan-1'] });
    await runStallSweeperPatrol(h2.deps);
    recs = recommendations(h2);
    expect(recs).toHaveLength(1);
    expect(String(recs[0]!.payload.recommendation)).toContain('stop or resume agent-pan-1');
  });

  it('idle-running: carries the WI-7 turn-end reading in recommendation evidence and the activity message (PAN-4371)', async () => {
    const row = parkedRow({
      orbit: 'idle-running',
      parkReason: 'agent-pan-1 is alive but has done nothing for 120 minutes and no pipeline stage owns the next move; last message reads as: blocked (0.84)',
      details: {
        agentId: 'agent-pan-1',
        idleMinutes: 120,
        turnEnd: { kind: 'reports_blocked', confidence: 0.84, model: 'm', summary: 'last message reads as: blocked (0.84)' },
      },
    });
    const h = harness([row], { liveAgents: ['agent-pan-1'] });
    await runStallSweeperPatrol(h.deps);
    const recs = recommendations(h);
    expect(recs).toHaveLength(1);
    expect(String(recs[0]!.payload.turnEnd)).toContain('blocked');
    expect(h.calls.activity[0]!.message).toContain('blocked');
  });

  it('idle-running: no turnEnd key in evidence when the row has no details.turnEnd', async () => {
    const row = parkedRow({ orbit: 'idle-running', details: { agentId: 'agent-pan-1', idleMinutes: 120 } });
    const h = harness([row], { liveAgents: ['agent-pan-1'] });
    await runStallSweeperPatrol(h.deps);
    const recs = recommendations(h);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.payload).not.toHaveProperty('turnEnd');
  });
});

describe('runStallSweeperPatrol — gates, exhaustion, escalation', () => {
  it('operator-gate rows are NEVER recommended, only re-surfaced on TTL', async () => {
    const h = harness([parkedRow({ orbit: 'operator-gate', parkReason: 'x'.repeat(900) })]);
    await runStallSweeperPatrol(h.deps);
    // PAN-7478: a long reason does not push the next step out of the feed row.
    expect(feedSentence(h.calls.activity[0]!.message, 'PAN-1')).toContain('x… Release: test release condition');
    expect(recommendations(h)).toHaveLength(0);
    expect(h.calls.events.some((e) => e.type === 'sweep.escalated')).toBe(true);
  });

  it('a row that exhausted its recommendation budget escalates instead of recommending', async () => {
    writeSweeperRowState('PAN-1', 'merge-failed', {
      recommendationCount: SWEEP_MAX_RECOMMENDATIONS_PER_ROW,
      lastRecommendedAt: new Date(NOW - 3 * HOUR).toISOString(),
      episodeStartedAt: new Date(NOW - 5 * HOUR).toISOString(),
    });
    const h = harness([parkedRow({ orbit: 'merge-failed' })]);
    await runStallSweeperPatrol(h.deps);
    expect(recommendations(h)).toHaveLength(0);
    expect(h.calls.events.some((e) => e.type === 'sweep.escalated'
      && String(e.payload.reason).includes('exhausted'))).toBe(true);
    // PAN-7478: the row says what releases it.
    expect(h.calls.activity.at(-1)).toMatchObject({ needsYou: true, message: expect.stringMatching(/needs a human\. .*Release: test release condition$/) });
  });

  it('recommendations cool down per orbit', async () => {
    writeSweeperRowState('PAN-1', 'merge-failed', {
      recommendationCount: 1,
      lastRecommendedAt: new Date(NOW - 30 * 60_000).toISOString(), // inside the 2h cooldown
      episodeStartedAt: new Date(NOW - 5 * HOUR).toISOString(),
    });
    const h = harness([parkedRow({ orbit: 'merge-failed' })]);
    await runStallSweeperPatrol(h.deps);
    expect(recommendations(h)).toHaveLength(0);
  });

  it('sweep.scan fires on population change only', async () => {
    writeSweeperSignature('PAN-1:merge-failed');
    const h = harness([parkedRow({ orbit: 'merge-failed' })]);
    await runStallSweeperPatrol(h.deps);
    expect(h.calls.events.some((e) => e.type === 'sweep.scan')).toBe(false);
  });
});

describe('runStallSweeperPatrol — event vocabulary and door isolation (PAN-4371)', () => {
  it('every emitted event type is one of sweep.scan, sweep.recommendation, sweep.escalated', async () => {
    const rows = [
      parkedRow({ issueId: 'PAN-1', orbit: 'zombie-session', details: { agentId: 'agent-pan-1' } }),
      parkedRow({ issueId: 'PAN-2', orbit: 'idle-running', details: { agentId: 'agent-pan-2', idleMinutes: 7200 } }),
      parkedRow({ issueId: 'PAN-3', orbit: 'operator-gate' }),
    ];
    const h = harness(rows, { liveAgents: ['agent-pan-1', 'agent-pan-2'] });
    await runStallSweeperPatrol(h.deps);
    const KNOWN_TYPES = new Set(['sweep.scan', 'sweep.recommendation', 'sweep.escalated']);
    expect(h.calls.events.length).toBeGreaterThan(0);
    for (const event of h.calls.events) {
      expect(KNOWN_TYPES.has(event.type), `unexpected event type ${event.type}`).toBe(true);
    }
  });

  it('runStallSweeperPatrol touches no door beyond the injected isAgentLive, emitActivity, emitEvent', async () => {
    const touched = new Set<string>();
    const deps: StallSweeperDeps = {
      now: NOW,
      resolveRows: async () => [parkedRow({ orbit: 'idle-running', details: { agentId: 'agent-pan-1', idleMinutes: 7200 } })],
      isAgentLive: (agentId) => { touched.add('isAgentLive'); return agentId === 'agent-pan-1'; },
      emitActivity: () => { touched.add('emitActivity'); },
      emitEvent: () => { touched.add('emitEvent'); },
    };
    await runStallSweeperPatrol(deps);
    expect([...touched].sort()).toEqual(['emitActivity', 'emitEvent', 'isAgentLive']);
  });
});

