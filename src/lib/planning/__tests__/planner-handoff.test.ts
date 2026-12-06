import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import {
  launchMs,
  plannerHasHandedOff,
  recordPlanningFinalized,
  type PlannerHandoffDeps,
} from '../planner-handoff.js';
import type { PipelineJournalEntry } from '../../cloister/pipeline-journal.js';

const T0 = '2026-12-05T10:00:00.000Z';
const BEFORE = '2026-12-05T09:00:00.000Z';
const AFTER = '2026-12-05T11:00:00.000Z';

function planner(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'agent-pan-6144-plan',
    issueId: 'PAN-6144',
    workspace: '/ws/pan-6144',
    startedAt: T0,
    ...overrides,
  };
}

function depsWith(entries: PipelineJournalEntry[], getAgentState: PlannerHandoffDeps['getAgentState'] = () => null): PlannerHandoffDeps {
  return { getAgentState, readJournal: () => entries };
}

describe('plannerHasHandedOff', () => {
  it('returns true for a planning.finalized entry at or after the planner\'s launch', async () => {
    const entries: PipelineJournalEntry[] = [
      { at: AFTER, type: 'planning.finalized', issueId: 'PAN-6144', data: { agentId: 'agent-pan-6144-plan' } },
    ];
    expect(await plannerHasHandedOff(planner(), depsWith(entries))).toBe(true);
  });

  it('returns false for a planning.finalized entry before the planner\'s current launch (resumed planner: startedAt old, launchStartedAt new)', async () => {
    const entries: PipelineJournalEntry[] = [
      { at: BEFORE, type: 'planning.finalized', issueId: 'PAN-6144', data: { agentId: 'agent-pan-6144-plan' } },
    ];
    const resumed = planner({ startedAt: BEFORE, launchStartedAt: T0 });
    expect(await plannerHasHandedOff(resumed, depsWith(entries))).toBe(false);
  });

  it('returns false for an entry of another issue or another agentId', async () => {
    const otherIssue: PipelineJournalEntry[] = [
      { at: AFTER, type: 'planning.finalized', issueId: 'PAN-9999', data: { agentId: 'agent-pan-6144-plan' } },
    ];
    expect(await plannerHasHandedOff(planner(), depsWith(otherIssue))).toBe(false);

    const otherAgent: PipelineJournalEntry[] = [
      { at: AFTER, type: 'planning.finalized', issueId: 'PAN-6144', data: { agentId: 'agent-pan-6144-plan-other' } },
    ];
    expect(await plannerHasHandedOff(planner(), depsWith(otherAgent))).toBe(false);
  });

  it('returns true when agent-<issue> launched at or after the planner', async () => {
    const deps = depsWith([], (agentId) => (agentId === 'agent-pan-6144' ? { startedAt: AFTER } : null));
    expect(await plannerHasHandedOff(planner(), deps)).toBe(true);
  });

  it('returns false when agent-<issue> launched before the planner (previous cycle)', async () => {
    const deps = depsWith([], (agentId) => (agentId === 'agent-pan-6144' ? { startedAt: BEFORE } : null));
    expect(await plannerHasHandedOff(planner(), deps)).toBe(false);
  });

  it('returns false, without throwing, when workspace, issueId or every launch time is missing, or readJournal / getAgentState throws', async () => {
    expect(await plannerHasHandedOff(planner({ workspace: '' }), depsWith([]))).toBe(false);
    expect(await plannerHasHandedOff(planner({ issueId: '' }), depsWith([]))).toBe(false);
    expect(await plannerHasHandedOff(planner({ startedAt: undefined }), depsWith([]))).toBe(false);

    const throwingJournal: PlannerHandoffDeps = {
      getAgentState: () => null,
      readJournal: () => { throw new Error('boom'); },
    };
    expect(await plannerHasHandedOff(planner(), throwingJournal)).toBe(false);

    const throwingAgentState: PlannerHandoffDeps = {
      getAgentState: () => { throw new Error('boom'); },
      readJournal: () => [],
    };
    expect(await plannerHasHandedOff(planner(), throwingAgentState)).toBe(false);
  });

  it('launchMs returns the latest parsable of startedAt, launchStartedAt, lastResumeAt, and null when none parses', () => {
    expect(launchMs({ startedAt: BEFORE, launchStartedAt: T0, lastResumeAt: AFTER })).toBe(Date.parse(AFTER));
    expect(launchMs({ startedAt: T0 })).toBe(Date.parse(T0));
    expect(launchMs({})).toBeNull();
    expect(launchMs({ startedAt: 'not-a-date' })).toBeNull();
  });
});

describe('recordPlanningFinalized then plannerHasHandedOff (real journal)', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'planner-handoff-'));
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it('round-trips through a real journal file', async () => {
    const agentId = 'agent-pan-6144-plan';
    recordPlanningFinalized(workspace, 'pan-6144', agentId);

    const result = await plannerHasHandedOff(
      planner({ workspace, id: agentId, startedAt: BEFORE }),
      { getAgentState: () => null },
    );
    expect(result).toBe(true);
  });
});
