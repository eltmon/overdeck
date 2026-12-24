/**
 * PAN-7198: when the derived issue state says that an issue has no plan. The
 * rule and the search for a plan are tested apart; the batch cases prove that
 * the loader feeds one to the other.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendPane, IssueState } from '@overdeck/contracts';

const listOriginSpecs = vi.hoisted(() => vi.fn<(projectPath: string) => Promise<ReadonlyMap<string, string> | null>>());
vi.mock('../../xbrief/origin-plans.js', () => ({ listOriginSpecs }));

import { loadIssueStatesForProject } from '../derived-issue-state.js';
import { derivePlanFact, planEvidenceFor, readRecordedPlans } from '../derived-plan-fact.js';

const pane = (role: string, state: BackendPane['state'] = 'working'): BackendPane => ({
  id: `pane-${role}`, issue: 'PAN-1', role, harness: 'claude-code', model: 'test', state, terminalId: 't',
});
const PAST_PLANNING: readonly IssueState[] = ['working', 'in-review', 'changes-requested', 'ready', 'merged', 'closed'];
const SPEC = JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { id: 'pan-1', title: 'Plan', status: 'proposed', items: [] } });

let project: string;

function write(rel: string, content = SPEC): void {
  const path = join(project, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'derived-plan-fact-'));
  listOriginSpecs.mockReset().mockResolvedValue(new Map());
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

describe('derivePlanFact', () => {
  it.each(PAST_PLANNING)('names the missing plan of an issue that is %s', (state) => {
    const facts = { specExists: false, panes: [] };
    expect(derivePlanFact({ ...facts, planEvidence: 'none-in-workspace' }, state)).toBe('missing');
    expect(derivePlanFact({ ...facts, planEvidence: 'none-on-record' }, state)).toBe('unrecorded');
    expect(derivePlanFact({ ...facts, planEvidence: 'found' }, state)).toBeUndefined();
    expect(derivePlanFact(facts, state)).toBeUndefined();
    expect(derivePlanFact({ ...facts, specExists: true, planEvidence: 'none-in-workspace' }, state)).toBeUndefined();
  });

  it.each(['backlog', 'parked', 'planned'] as const)('says nothing about an issue that is %s', (state) => {
    expect(derivePlanFact({ specExists: false, panes: [], planEvidence: 'none-in-workspace' }, state)).toBeUndefined();
  });

  it('says that a plan is being written while the planner is live', () => {
    const facts = { specExists: false, planEvidence: 'none-in-workspace' } as const;
    expect(derivePlanFact({ ...facts, panes: [pane('plan')] }, 'working')).toBe('planning');
    expect(derivePlanFact({ ...facts, panes: [pane('plan', 'exited')] }, 'working')).toBe('missing');
    expect(derivePlanFact({ ...facts, panes: [pane('work')] }, 'working')).toBe('missing');
    expect(derivePlanFact({ ...facts, panes: [pane('plan')] }, 'in-review')).toBe('missing');
  });
});

describe('planEvidenceFor', () => {
  const facts = { specExists: false, hasWorkspaceDir: true, pastPlanning: true };
  const search = (over: Partial<typeof facts> = {}) => (
    planEvidenceFor('PAN-1', project, { ...facts, ...over }, () => readRecordedPlans(project))
  );

  it('never lists the remote branch when a plan on disk settles it, or nothing has started', async () => {
    expect(await search({ specExists: true })).toBe('found');
    expect(await search({ pastPlanning: false })).toBeUndefined();
    write('workspaces/feature-pan-1/.overdeck/spec.vbrief.json');
    expect(await search()).toBe('found');
    expect(listOriginSpecs).not.toHaveBeenCalled();
  });

  it('counts a draft in the authored path, also one that cannot be parsed', async () => {
    write('workspaces/feature-pan-1/.pan/spec.vbrief.json', '{');
    expect(await search()).toBe('found');
  });

  it('counts a spec that is only on the remote default branch, or in a legacy vbrief folder', async () => {
    listOriginSpecs.mockResolvedValue(new Map([['PAN-1', '.pan/specs/x']]));
    expect(await search()).toBe('found');
    listOriginSpecs.mockResolvedValue(null);
    write('vbrief/completed/2026-05-08-PAN-1-old.vbrief.json');
    expect(await search()).toBe('found');
  });

  it('says where no plan was found, and nothing when the remote branch cannot be listed', async () => {
    expect(await search()).toBe('none-in-workspace');
    expect(await search({ hasWorkspaceDir: false })).toBe('none-on-record');
    listOriginSpecs.mockResolvedValue(null);
    expect(await search()).toBeUndefined();
    expect(await search({ hasWorkspaceDir: false })).toBeUndefined();
  });
});

describe('the batch loader', () => {
  const ahead = (name: string) => ({ name, aheadOfMain: 1, pushed: true });
  const load = (open: Record<string, boolean>, panes: readonly BackendPane[] = [], branches: readonly string[] = []) => (
    loadIssueStatesForProject(project, Object.keys(open), {
      panes,
      issues: Object.fromEntries(Object.entries(open).map(([id, isOpen]) => [id, { open: isOpen, labels: [] }])),
      listPullRequests: async () => [],
      readBranch: async (_project, branch) => (branches.includes(branch) ? ahead(branch) : null),
    })
  );

  it('names the missing plan, and lists the remote branch once for the batch', async () => {
    mkdirSync(join(project, 'workspaces', 'feature-pan-1'), { recursive: true });
    write('.pan/specs/2026-12-23-PAN-3-planned.xbrief.json');
    listOriginSpecs.mockResolvedValue(new Map([['PAN-4', '.pan/specs/x']]));

    const states = await load({ 'PAN-1': true, 'PAN-2': false, 'PAN-3': false, 'PAN-4': false }, [], ['feature/pan-1']);
    expect(states.get('PAN-1')).toMatchObject({ state: 'working', plan: 'missing' });
    expect(states.get('PAN-2')).toMatchObject({ state: 'closed', plan: 'unrecorded' });
    expect(states.get('PAN-3')).not.toHaveProperty('plan');
    expect(states.get('PAN-4')).not.toHaveProperty('plan');
    expect(listOriginSpecs).toHaveBeenCalledTimes(1);
  });

  it('says that a plan is being written while the planner runs', async () => {
    mkdirSync(join(project, 'workspaces', 'feature-pan-1'), { recursive: true });
    expect((await load({ 'PAN-1': true }, [pane('plan')])).get('PAN-1')).toMatchObject({ state: 'working', plan: 'planning' });
  });

  it('never lists the remote branch for issues that have not started or have a plan', async () => {
    write('.pan/specs/2026-12-23-PAN-2-planned.xbrief.json');
    const states = await load({ 'PAN-1': true, 'PAN-2': true }, [], ['feature/pan-2']);
    expect(states.get('PAN-1')).toEqual({ issueId: 'PAN-1', state: 'backlog' });
    expect(states.get('PAN-2')).not.toHaveProperty('plan');
    expect(listOriginSpecs).not.toHaveBeenCalled();
  });
});
