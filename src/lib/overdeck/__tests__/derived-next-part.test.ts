/** PAN-8466: a ticket goes on after a merged part, in both loaders and in its membership. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BackendPane, DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({ path: '' }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../projects.js')>(),
  resolveProjectFromIssueSync: () => ({ projectKey: 'demo', projectPath: project.path }),
}));
vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import { appendPipelineEntry, type PipelineJournalEntryType } from '../../cloister/pipeline-journal.js';
import { deriveIssueState, loadIssueStateFacts, loadIssueStatesForProject, prFromGhRow } from '../derived-issue-state.js';
import type { GhPrRow } from '../pr-listing.js';
import type { WorkStartFacts } from '../work-start-state.js';

const URL = 'https://github.com/o/r/pull/7';
const pane = (role: string, state: BackendPane['state'] = 'working'): BackendPane => ({
  id: `pane-${role}`, issue: 'PAN-1', role, harness: 'claude-code', model: 'test', state, terminalId: 't',
});

let workspace: string;
let row: GhPrRow;
let open: boolean;

const journal = (type: PipelineJournalEntryType, data: Record<string, unknown> = {}) => appendPipelineEntry(workspace, { type, issueId: 'PAN-1', data });
const request = (mergedPr = 7) => journal('part.next-requested', { part: 2, mergedPart: 1, mergedPr, mergedPrUrl: URL, closedItems: ['one'] });

/** Both loaders, which must agree. */
async function state(panes: readonly BackendPane[] = [], workStart: WorkStartFacts | null = null): Promise<DerivedIssueState> {
  const issue = { open, labels: [] };
  const deps = {
    panes, issue, readBranch: async () => null, readPaneText: async () => '', approvalAtHead: () => undefined, isDeftPipeline: async () => false,
    readWorkStart: () => workStart, readPrOutsidePipeline: (async () => undefined) as never,
  };
  const alone = deriveIssueState(await loadIssueStateFacts('PAN-1', { ...deps, readPr: async () => prFromGhRow(row) }));
  const batch = (await loadIssueStatesForProject(project.path, ['PAN-1'], { ...deps, issues: { 'PAN-1': issue }, listPullRequests: async () => [row] })).get('PAN-1')!;
  expect(batch).toEqual(alone);
  return alone;
}

beforeEach(() => {
  project.path = mkdtempSync(join(tmpdir(), 'pan-next-part-'));
  workspace = join(project.path, 'workspaces', 'feature-pan-1');
  mkdirSync(join(workspace, '.overdeck'), { recursive: true });
  open = true;
  row = {
    number: 7, url: URL, state: 'MERGED', mergedAt: '2026-12-27T12:00:00Z', headRefName: 'feature/pan-1', headRefOid: 'a'.repeat(40),
    mergeable: 'UNKNOWN', statusCheckRollup: [],
  } as GhPrRow;
});
afterEach(() => { rmSync(project.path, { recursive: true, force: true }); });

describe('a ticket that goes on after a merged part (PAN-8466)', () => {
  it.each([
    ['planning', [pane('plan')]], ['building', [pane('work')]], ['waiting', []], ['waiting', [pane('plan', 'exited')]],
  ] as const)('is %s, and no longer merged', async (phase, panes) => {
    journal('merge.completed');
    request();
    const derived = await state(panes);
    expect(derived.state).toBe(phase === 'waiting' ? 'backlog' : 'working');
    expect(derived.pr).toBeUndefined();
    expect(derived.mergedSlice).toEqual({ number: 7, url: URL, nextPart: { part: 2, mergedPart: 1, phase } });
  });

  it.each<[string, () => void]>([
    ['nobody asked for a next part', () => undefined],
    ['the request names another pull request', () => { request(6); }],
    ['the next part is merged too', () => { request(); journal('merge.completed'); }],
  ])('stays merged when %s', async (_, happens) => {
    happens();
    const derived = await state();
    expect(derived.state).toBe('merged');
    expect(derived.mergedSlice).toBeUndefined();
    expect(derived.pr).toMatchObject({ number: 7, merged: true });
  });

  it('is closed when the issue is closed', async () => {
    request();
    open = false;
    expect(await state()).not.toHaveProperty('mergedSlice');
    expect((await state()).state).toBe('closed');
  });

  it('shows the open pull request of the next part as that of every issue', async () => {
    request();
    row = { ...row, number: 8, state: 'OPEN', mergedAt: null } as GhPrRow;
    const derived = await state();
    expect(derived).toMatchObject({ state: 'in-review', pr: { number: 8 } });
    expect(derived.mergedSlice).toBeUndefined();
  });

  it('says that the work of the next part did not start', async () => {
    const failed: WorkStartFacts = { lastHandoff: { type: 'handoff.abandoned', at: '2026-12-28T12:00:00Z', data: { outcome: 'failed', error: 'no model' } }, workAgentStartedAt: null };
    expect(await state([], failed)).not.toHaveProperty('workStart');
    request();
    expect(await state([], failed)).toMatchObject({ attention: 'work-not-started', workStart: { status: 'not-started', error: 'no model' } });
  });
});
