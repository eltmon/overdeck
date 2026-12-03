import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  advanceMergeDwell,
  evictionFor,
  resolveMergeReconciliation,
  type RiverEffectsApi,
} from '../RiverCanvas';
import {
  HOOK_HEAT_BUMP,
  HOOK_RATE_BUMP,
  TOOL_TICKER_CHANCE,
  planConfluenceChoreography,
  runConfluenceCommands,
  useConfluenceChoreography,
} from '../useConfluenceChoreography';
import type { ConfluenceOrb, HookStreamEntry } from '../useConfluenceData';

function orb(id: string, overrides: Partial<ConfluenceOrb> = {}): ConfluenceOrb {
  return {
    id,
    project: 'overdeck',
    role: 'work',
    stage: 'WORK',
    title: id,
    state: 'active',
    convoy: null,
    yieldReason: null,
    yieldedByScheduler: false,
    warn: null,
    broken: false,
    model: 'gpt-5.6-sol',
    harness: null,
    labels: [],
    glyph: 'G',
    lastActivity: '2026-08-02T12:00:00.000Z',
    waitUntil: 0,
    thinkUntil: 0,
    compactT: 0,
    spend: 0,
    issueState: null,
    attention: null,
    parkedOrbit: null,
    parkedAt: null,
    orbitReason: null,
    ...overrides,
  };
}

function hook(issueId: string, sequence = 1): HookStreamEntry {
  return {
    sequence,
    source: 'hook',
    agentId: `agent-${issueId.toLowerCase()}`,
    issueId,
    tool: 'Read',
    hookName: 'PreToolUse',
    family: 'tool_read',
    ts: Date.parse('2026-08-02T12:00:00.000Z'),
  };
}

function effects(): RiverEffectsApi {
  return {
    emitSparks: vi.fn(),
    emitRing: vi.fn(),
    emitTicker: vi.fn(),
    playTide: vi.fn(),
    playThaw: vi.fn(),
    playSweep: vi.fn(),
    playFlare: vi.fn(),
    gateFlash: vi.fn(),
  };
}

describe('Confluence choreography dispatch table', () => {
  it('holds ready and merged orbs in MERGE until their dwell expires', () => {
    expect(advanceMergeDwell('MERGE', 'ready', 0, 1)).toEqual({ remaining: 0, shouldStart: false });
    expect(advanceMergeDwell('MERGE', 'merged', 2, 0.5)).toEqual({ remaining: 1.5, shouldStart: false });
    expect(advanceMergeDwell('MERGE', 'merged', 1.5, 1.5)).toEqual({ remaining: 0, shouldStart: true });
    expect(advanceMergeDwell('REVIEW', 'merged', 0, 1)).toEqual({ remaining: 0, shouldStart: false });
  });

  it('recovers a failed merge during or after the portal comet', () => {
    expect(resolveMergeReconciliation('failed', true, false, true)).toEqual({
      retired: false,
      cancelMerge: true,
      shouldSpawn: false,
    });
    expect(resolveMergeReconciliation('failed', false, true, false)).toEqual({
      retired: false,
      cancelMerge: false,
      shouldSpawn: true,
    });
    expect(resolveMergeReconciliation('active', false, true, false)).toEqual({
      retired: true,
      cancelMerge: false,
      shouldSpawn: false,
    });
  });

  it('retires an orb first seen already merged without spawning it', () => {
    expect(resolveMergeReconciliation('active', false, false, false, 'merged')).toEqual({
      retired: true,
      cancelMerge: false,
      shouldSpawn: false,
    });
    // Seen before it merged: the orb exists, so the dwell plays the real merge.
    expect(resolveMergeReconciliation('active', true, false, false, 'merged')).toEqual({
      retired: false,
      cancelMerge: false,
      shouldSpawn: false,
    });
    // An operator hold on a merged issue still sits on the shelf.
    expect(resolveMergeReconciliation('shelf', false, false, false, 'merged')).toEqual({
      retired: false,
      cancelMerge: false,
      shouldSpawn: true,
    });
    expect(resolveMergeReconciliation('active', false, false, false, 'ready')).toEqual({
      retired: false,
      cancelMerge: false,
      shouldSpawn: true,
    });
  });

  it('maps hook, stage, yield, resume, thaw, and dispatch changes to exact effects', () => {
    expect(HOOK_HEAT_BUMP).toBe(0.06);
    expect(HOOK_RATE_BUMP).toBe(0.13);
    expect(TOOL_TICKER_CHANCE).toBe(0.13);

    const previous = new Map([
      ['PAN-1', orb('PAN-1')],
      ['PAN-2', orb('PAN-2', { state: 'stale' })],
      ['PAN-3', orb('PAN-3', { state: 'shelf', yieldReason: 'yield: older' })],
      ['PAN-4', orb('PAN-4', { issueState: 'ready' })],
      ['PAN-5', orb('PAN-5')],
      ['PAN-6', orb('PAN-6')],
      ['PAN-50', orb('PAN-50', { role: 'review', stage: 'REVIEW' })],
    ]);
    const current = new Map([
      ['PAN-1', orb('PAN-1', { stage: 'REVIEW', role: 'review' })],
      // PAN-2's data says it is ALIVE again (stale → active): the honest thaw.
      ['PAN-2', orb('PAN-2', { state: 'active' })],
      ['PAN-3', orb('PAN-3')],
      ['PAN-4', orb('PAN-4', { issueState: 'merged' })],
      ['PAN-5', orb('PAN-5', { state: 'shelf', yieldedByScheduler: true, yieldReason: 'yield: freeing a slot for PAN-50' })],
      ['PAN-6', orb('PAN-6', { state: 'failed', attention: 'stuck' })],
      ['PAN-50', orb('PAN-50', { role: 'review', stage: 'REVIEW' })],
      ['PAN-99', orb('PAN-99', { role: 'plan', stage: 'PLAN' })],
    ]);
    const rolls = [0.12];
    const commands = planConfluenceChoreography({
      previous,
      current,
      hookEvents: [hook('PAN-2')],
      random: () => rolls.shift() ?? 1,
    });

    // Thaw is data-driven (stale → active in the snapshot), never beat-driven.
    expect(commands).toContainEqual({ type: 'thaw', issueId: 'PAN-2' });
    expect(commands).toContainEqual({
      type: 'sparks',
      issueId: 'PAN-2',
      color: '#00d4ff',
      agentId: 'agent-pan-2',
      heatBump: 0.06,
      specRateBump: 0.13,
    });
    expect(commands).toContainEqual({ type: 'ticker', text: 'PAN-2 · Read', color: '#00d4ff' });
    expect(commands).toContainEqual({ type: 'ring', issueId: 'PAN-1', color: '#ffb800' });
    expect(commands).toContainEqual({ type: 'sparks', issueId: 'PAN-1', color: '#ffb800', heatBump: 0, specRateBump: 0 });
    expect(commands).toContainEqual({ type: 'gate', stage: 'REVIEW' });
    expect(commands.filter((command) => command.type === 'tide')).toStrictEqual([{ type: 'tide', targetId: 'PAN-5' }]);
    expect(commands).toContainEqual({ type: 'ring', issueId: 'PAN-3', color: '#39ff14' });
    // A new plan orb plans nothing: reconcile already drew it in its column.
    expect(commands.some((command) => 'issueId' in command && command.issueId === 'PAN-99')).toBe(false);
    // ready → merged plans nothing: the canvas starts the portal comet itself from the merged issue state.
    expect(commands.some((command) => 'issueId' in command && command.issueId === 'PAN-4')).toBe(false);
    expect(commands.some((command) => 'issueId' in command && command.issueId === 'PAN-6')).toBe(false);

    const api = effects();
    runConfluenceCommands(commands, api);
    expect(api.playThaw).toHaveBeenCalledWith('PAN-2');
    expect(api.emitSparks).toHaveBeenCalledWith('PAN-2', '#00d4ff', 'agent-pan-2', 0.06);
    expect(api.emitRing).toHaveBeenCalledWith('PAN-1', '#ffb800');
    expect(api.gateFlash).toHaveBeenCalledWith('REVIEW');
    expect(vi.mocked(api.playTide).mock.calls).toEqual([['PAN-5']]);
  });

  it('plans at most one ticker for one hook event', () => {
    const plan = (random: () => number) => planConfluenceChoreography({
      previous: new Map([['PAN-1', orb('PAN-1')]]),
      current: new Map([['PAN-1', orb('PAN-1')]]),
      hookEvents: [hook('PAN-1')],
      random,
    }).filter((command) => command.type === 'ticker');

    expect(plan(() => 0)).toEqual([{ type: 'ticker', text: 'PAN-1 · Read', color: '#00d4ff' }]);
    expect(plan(() => 1)).toEqual([]);
  });

  it('plans no command for a new plan orb that the previous cast did not have', () => {
    const commands = planConfluenceChoreography({
      previous: new Map([['PAN-1', orb('PAN-1')]]),
      current: new Map([
        ['PAN-1', orb('PAN-1')],
        ['PAN-99', orb('PAN-99', { role: 'plan', stage: 'PLAN' })],
      ]),
      hookEvents: [],
    });

    expect(commands).toEqual([]);
  });

  it('plays a tide that names only its target when the scheduler yields an orb', () => {
    const previous = new Map([['PAN-5', orb('PAN-5')]]);
    const current = new Map([
      ['PAN-5', orb('PAN-5', { state: 'shelf', yieldedByScheduler: true, yieldReason: 'yield: freeing a slot' })],
      ['PAN-11', orb('PAN-11', { role: 'review', stage: 'REVIEW' })],
    ]);

    const commands = planConfluenceChoreography({ previous, current, hookEvents: [] });
    expect(commands).toStrictEqual([{ type: 'tide', targetId: 'PAN-5' }]);

    const api = effects();
    runConfluenceCommands(commands, api);
    expect(vi.mocked(api.playTide).mock.calls).toEqual([['PAN-5']]);
  });

  it('plays no tide for a pause the scheduler did not make', () => {
    const previous = new Map([['PAN-5', orb('PAN-5')]]);
    const current = new Map([
      ['PAN-5', orb('PAN-5', { state: 'shelf', yieldedByScheduler: false, yieldReason: 'operator hold' })],
    ]);

    expect(planConfluenceChoreography({ previous, current, hookEvents: [] })).toEqual([]);
  });

  it('emits sparks for same-second events with distinct domain sequences', () => {
    const api = effects();
    const effectsRef = { current: api };
    const orbs = [orb('PAN-1')];
    const first = hook('PAN-1', 1);
    const second = hook('PAN-1', 2);
    const { rerender } = renderHook(
      ({ entries }) => useConfluenceChoreography(orbs, entries, effectsRef),
      { initialProps: { entries: [first] } },
    );

    rerender({ entries: [first, second] });

    expect(api.emitSparks).toHaveBeenCalledTimes(1);
    expect(api.emitSparks).toHaveBeenCalledWith('PAN-1', '#00d4ff', 'agent-pan-1', HOOK_HEAT_BUMP);
  });

  it('emits lifecycle-only sparks without requiring a named hook', () => {
    const commands = planConfluenceChoreography({
      previous: new Map([['PAN-1', orb('PAN-1')]]),
      current: new Map([['PAN-1', orb('PAN-1', { harness: 'codex' })]]),
      hookEvents: [{
        sequence: 1,
        source: 'lifecycle',
        agentId: 'agent-pan-1',
        issueId: 'PAN-1',
        tool: 'idle',
        hookName: 'Lifecycle',
        family: 'lifecycle',
        ts: Date.parse('2026-08-02T12:00:00.000Z'),
      }],
      random: () => 1,
    });

    expect(commands).toContainEqual({
      type: 'sparks',
      issueId: 'PAN-1',
      color: '#e8edf8',
      agentId: 'agent-pan-1',
      heatBump: HOOK_HEAT_BUMP,
      specRateBump: HOOK_RATE_BUMP,
    });
  });

  it('plans and runs a frame without scheduling wall-clock choreography timers', () => {
    vi.useFakeTimers();
    try {
      const commands = planConfluenceChoreography({
        previous: new Map([['PAN-1', orb('PAN-1')]]),
        current: new Map([['PAN-1', orb('PAN-1', { stage: 'REVIEW' })]]),
        hookEvents: [hook('PAN-1')],
        random: () => 1,
      });
      runConfluenceCommands(commands, effects());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── Sweep choreography (PAN-3490) ───────────────────────────────────────────

import { planSweepCommands } from '../useConfluenceChoreography';
import type { DomainEvent } from '@overdeck/contracts';

let sweepSequence = 1000;
function sweepEvent(type: string, payload: Record<string, unknown>): DomainEvent {
  sweepSequence += 1;
  return { type, sequence: sweepSequence, timestamp: '2026-08-02T13:00:00.000Z', payload } as unknown as DomainEvent;
}

describe('planSweepCommands', () => {
  it('sweep.scan raises the lantern beam once per batch plus a census ticker', () => {
    const commands = planSweepCommands([
      sweepEvent('sweep.scan', { issueCount: 12, rowCount: 14, rows: [] }),
      sweepEvent('sweep.scan', { issueCount: 12, rowCount: 14, rows: [] }),
    ]);
    expect(commands.filter((command) => command.type === 'sweep-tide')).toHaveLength(1);
    expect(commands.some((command) => command.type === 'ticker' && command.text.includes('12 parked'))).toBe(true);
  });

  it('sweep.escalated fires a signal flare without moving the orb', () => {
    const commands = planSweepCommands([
      sweepEvent('sweep.escalated', { issueId: 'MIN-924', orbit: 'operator-gate', reason: 'paused' }),
    ]);
    expect(commands).toContainEqual({ type: 'flare', issueId: 'MIN-924' });
    expect(commands.some((command) => command.type === 'ticker' && command.text.includes('needs operator'))).toBe(true);
    expect(commands.filter((command) => command.type === 'thaw')).toHaveLength(0);
  });

  it('runs sweep observation commands through the effects dispatch table', () => {
    const api = effects();
    runConfluenceCommands(planSweepCommands([
      sweepEvent('sweep.scan', { issueCount: 3, rowCount: 3, rows: [] }),
      sweepEvent('sweep.escalated', { issueId: 'PAN-2', orbit: 'operator-gate', reason: 'paused' }),
    ]), api);
    expect(api.playSweep).toHaveBeenCalledOnce();
    expect(api.playThaw).not.toHaveBeenCalled();
    expect(api.playFlare).toHaveBeenCalledWith('PAN-2');
  });

  it('ignores non-sweep events entirely', () => {
    const commands = planSweepCommands([
      sweepEvent('agent.activity_changed', { agentId: 'agent-pan-1' }),
    ]);
    expect(commands).toHaveLength(0);
  });
});

describe('evictionFor (PAN-4523 render-layer eviction)', () => {
  it('drops shelf and stale orbs, fades other active orbs, and merges only a merged MERGE orb', () => {
    expect(evictionFor('shelf', 'WORK', null)).toBe('drop');
    expect(evictionFor('stale', 'REVIEW', 'in-review')).toBe('drop');
    expect(evictionFor('active', 'WORK', 'working')).toBe('fade');
    expect(evictionFor('active', 'MERGE', 'merged')).toBe('merge');
    // An orb that leaves MERGE before its issue merged did not merge: it fades.
    expect(evictionFor('active', 'MERGE', 'ready')).toBe('fade');
    expect(evictionFor('active', 'MERGE', null)).toBe('fade');
    expect(evictionFor('active', 'WORK', 'merged')).toBe('fade');
    // An operator-held merged issue (state 'shelf') must drop with the shelf
    // cap, not animate through the portal as a completed merge (PAN-4523 review).
    expect(evictionFor('shelf', 'MERGE', 'merged')).toBe('drop');
    expect(evictionFor('stale', 'MERGE', 'merged')).toBe('drop');
  });

  it('keeps exactly eight shelf orbs through an eight-to-eight replacement', () => {
    const live = new Map(Array.from({ length: 8 }, (_, index) =>
      [`PAN-${index}`, orb(`PAN-${index}`, { state: 'shelf', stage: 'WORK' })] as const));
    const nextIds = new Set([...Array.from({ length: 7 }, (_, index) => `PAN-${index}`), 'PAN-99']);

    for (const [id, existing] of live) {
      if (nextIds.has(id)) continue;
      if (evictionFor(existing.state, existing.stage, existing.issueState) === 'drop') live.delete(id);
    }
    live.set('PAN-99', orb('PAN-99', { state: 'shelf', stage: 'WORK' }));

    expect(live.size).toBe(8);
    expect([...live.values()].every((candidate) => candidate.state === 'shelf')).toBe(true);
  });
});

describe('honest thaw semantics (PAN-3490 follow-up)', () => {
  it('a hook beat on an orb that STAYS stale sparks but never thaws', () => {
    const previous = new Map([['PAN-2', orb('PAN-2', { state: 'stale' })]]);
    const current = new Map([['PAN-2', orb('PAN-2', { state: 'stale' })]]);
    const commands = planConfluenceChoreography({
      previous,
      current,
      hookEvents: [hook('PAN-2')],
      random: () => 1,
    });
    expect(commands.filter((command) => command.type === 'thaw')).toHaveLength(0);
    expect(commands.some((command) => command.type === 'sparks' && command.issueId === 'PAN-2')).toBe(true);
  });

  function thawsFor(next: Partial<ConfluenceOrb>) {
    return planConfluenceChoreography({
      previous: new Map([['PAN-2', orb('PAN-2', { state: 'stale' })]]),
      current: new Map([['PAN-2', orb('PAN-2', next)]]),
      hookEvents: [],
    }).filter((command) => command.type === 'thaw');
  }

  it('plays no thaw when a stale orb moves to the shelf', () => {
    expect(thawsFor({ state: 'shelf', yieldReason: 'operator hold' })).toEqual([]);
  });

  it('plays exactly one thaw when a stale orb becomes active', () => {
    expect(thawsFor({ state: 'active' })).toEqual([{ type: 'thaw', issueId: 'PAN-2' }]);
  });

  it('plays no thaw when a stale orb becomes failed', () => {
    expect(thawsFor({ state: 'failed', attention: 'stuck' })).toEqual([]);
  });
});
