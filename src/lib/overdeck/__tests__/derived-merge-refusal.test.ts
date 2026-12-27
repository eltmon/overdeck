/** PAN-7580: from the journal of a refused merge to the one entry in "Needs you", and every way in which it ends. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildNeedsYouList, createActivityFeedFold, type DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({ path: '' }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../projects.js')>(),
  resolveProjectFromIssueSync: () => ({ projectKey: 'demo', projectPath: project.path }),
}));
vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import { requestOperatorDecision } from '../../cloister/operator-decision.js';
import { appendPipelineEntry, type PipelineJournalEntryType, readPipelineJournal } from '../../cloister/pipeline-journal.js';
import { deriveIssueState, loadIssueStateFacts, loadIssueStatesForProject } from '../derived-issue-state.js';
import type { GhPrRow } from '../pr-listing.js';

const HEAD = 'a'.repeat(40);
const URL = 'https://github.com/o/r/pull/7';
const WORKFLOW = { reason: 'GitHub does not let Overdeck merge PR #7', refusal: 'workflow-files', refusedTo: 'app', files: ['ci.yml'] };

describe('a refused merge in "Needs you"', () => {
  let workspace: string;
  let row: GhPrRow;
  let issue: { open: boolean; labels: string[] };
  let approved: boolean | undefined;

  const journal = (type: PipelineJournalEntryType, data: Record<string, unknown> = {}, source = 'merge-button') => appendPipelineEntry(workspace, { type, issueId: 'PAN-1', source, data });
  const refused = (data: Record<string, unknown> = {}, source?: string) => journal('merge.failed', { reason: 'Workspace has uncommitted changes', head: HEAD.slice(0, 8), prUrl: URL, ...data }, source);
  /** Both loaders, which must agree. */
  const state = async (): Promise<DerivedIssueState> => {
    const deps = {
      panes: [], issue, readBranch: async () => null, approvalAtHead: () => approved, isDeftPipeline: async () => false,
      readWorkStart: () => null, readPrOutsidePipeline: (async () => undefined) as never,
    };
    const { prFromGhRow } = await import('../derived-issue-state.js');
    const alone = deriveIssueState(await loadIssueStateFacts('PAN-1', { ...deps, readPr: async () => prFromGhRow(row) }));
    const batch = (await loadIssueStatesForProject(project.path, ['PAN-1'], { ...deps, issues: { 'PAN-1': issue }, listPullRequests: async () => [row] })).get('PAN-1')!;
    expect(batch.mergeRefusal).toEqual(alone.mergeRefusal);
    expect(batch.attention).toBe(alone.attention);
    return alone;
  };
  /** The Activity rows of the same journal: the list reads both. */
  const feedRows = () => {
    const feed = createActivityFeedFold();
    for (const entry of readPipelineJournal(workspace)) feed.apply({ type: 'pipeline.journal', timestamp: entry.at, payload: { issueId: 'PAN-1', entry } });
    return feed.rows();
  };
  const items = async () => {
    const { attention, mergeRefusal } = await state();
    return buildNeedsYouList({
      subjects: [], decisions: [], flywheelRows: [], feedRows: feedRows(), titles: new Map([['PAN-1', 'Faster CI']]), derived: { 'PAN-1': { attention, mergeRefusal } },
      projectOf: { issue: () => 'demo', conversation: () => undefined },
    });
  };

  beforeEach(() => {
    project.path = mkdtempSync(join(tmpdir(), 'pan-merge-refusal-'));
    workspace = join(project.path, 'workspaces', 'feature-pan-1');
    mkdirSync(join(workspace, '.overdeck'), { recursive: true });
    issue = { open: true, labels: [] };
    approved = undefined; // Nobody has to know it: the merge began, so the gate had proven it.
    row = {
      number: 7, url: URL, state: 'OPEN', headRefName: 'feature/pan-1', headRefOid: HEAD, mergeable: 'MERGEABLE',
      statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    } as GhPrRow;
  });
  afterEach(() => { rmSync(project.path, { recursive: true, force: true }); });

  it('is one entry that says what to do and where, with the link', async () => {
    refused();
    expect(await items()).toEqual([{
      key: 'issue:PAN-1', kind: 'issue', issueId: 'PAN-1', projectKey: 'demo', title: expect.stringContaining('Faster CI'), target: URL,
      ask: 'PR #7 is approved, but could not be merged. Solve what is named here, then press Merge on the issue page: Workspace has uncommitted changes',
    }]);
  });

  it('for a workflow file only when the agent could not settle it, and the permission comes last', async () => {
    refused(WORKFLOW);
    expect(await items()).toEqual([]);
    journal('merge.repair-requested', { head: HEAD.slice(0, 8) });
    expect(await items()).toEqual([]);
    journal('merge.refusal-escalated', { head: HEAD.slice(0, 8), reason: 'no agent can be reached' });
    const [item, ...others] = await items();
    expect(others).toEqual([]);
    expect(item!.ask).toBe('PR #7 is approved, but GitHub does not let Overdeck merge it, because main and this pull request both changed ci.yml. '
      + 'Open the pull request on GitHub and press Merge there. To let Overdeck do it next time, open the settings of your GitHub App and set the permission Workflows to write.');
  });

  it('for a reason that passes by itself only after its 45 minutes', async () => {
    journal('merge.retrying', { reason: 'fetch failed', passing: 'no-answer', since: '2026-12-27T10:00:00Z', head: HEAD.slice(0, 8), where: 'merge' });
    expect(await items()).toEqual([]);
    journal('merge.refusal-escalated', { head: HEAD.slice(0, 8), reason: 'still no-answer after 45 minutes' });
    journal('merge.attempted'); // it is tried further
    expect((await items())[0]!.ask).toBe('PR #7 is approved, but GitHub has not answered for 45 minutes. Check the connection of this machine, then press Merge on the issue page.');
  });

  it.each<[string, () => void]>([
    ['the operator cancels it, or GitHub answers and it waits for checks', () => journal('merge.retrying', { settled: true })],
    ['it is merged', () => { journal('merge.completed'); row = { ...row, state: 'MERGED', mergedAt: '2026-12-27T12:00:00Z' }; }],
    ['another reason takes its place that calls nobody', () => refused({ rearmed: true })],
  ])('the entry of a merge that was tried for 45 minutes leaves the list when %s', async (_, happens) => {
    journal('merge.retrying', { reason: 'fetch failed', passing: 'no-answer', since: '2026-12-27T10:00:00Z', head: HEAD.slice(0, 8), where: 'gate' });
    journal('merge.refusal-escalated', { head: HEAD.slice(0, 8), reason: 'still no-answer after 45 minutes' });
    expect(await items()).toHaveLength(1);
    happens();
    expect(await items()).toEqual([]);
  });

  it('the entry of a workflow file leaves the list with a new attempt', async () => {
    refused(WORKFLOW);
    journal('merge.refusal-escalated', { head: HEAD.slice(0, 8), reason: 'no agent can be reached' });
    expect(await items()).toHaveLength(1);
    journal('merge.attempted');
    expect(await items()).toEqual([]);
  });

  it('is one entry with an open question of the agent, and none once the pull request is merged', async () => {
    refused(WORKFLOW);
    journal('merge.refusal-escalated', { head: HEAD.slice(0, 8), reason: 'x' });
    requestOperatorDecision(workspace, { issueId: 'PAN-1', agentId: 'agent-pan-1', question: 'Please press Merge on GitHub.', options: ['Done', 'Leave it'] });
    expect(await state()).toMatchObject({ attention: 'needs-you' });
    expect((await state()).mergeRefusal).toBeUndefined();
    expect(await items()).toHaveLength(1);
    journal('merge.completed');
    row = { ...row, state: 'MERGED', mergedAt: '2026-12-27T12:00:00Z' };
    expect(await items()).toEqual([]);
  });

  it('a question about something else outlives the merge of a part', async () => {
    requestOperatorDecision(workspace, { issueId: 'PAN-1', agentId: 'agent-pan-1', question: 'Which colour?', options: ['Red', 'Blue'] });
    journal('merge.attempted');
    journal('merge.completed');
    expect((await state()).attention).toBe('needs-you');
  });

  it.each<[string, () => void]>([
    ['a new attempt', () => journal('merge.attempted')],
    ['a new review', () => journal('review.requested')],
    ['a new verification', () => journal('verification.started')],
    ['a new head, also when nobody asked for a review', () => { row = { ...row, headRefOid: 'b'.repeat(40) }; }],
    ['a merge by hand on GitHub', () => { row = { ...row, state: 'MERGED', mergedAt: '2026-12-27T12:00:00Z' }; }],
    ['the end of the issue', () => { issue = { open: false, labels: [] }; }],
    ['a conflict, which goes to the agent', () => { row = { ...row, mergeable: 'CONFLICTING' }; }],
    ['failed checks, which go to the agent', () => { row = { ...row, statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }] }; }],
    ['a review that asks for changes', () => { row = { ...row, reviewDecision: 'CHANGES_REQUESTED' }; }],
  ])('ends with %s', async (_, happens) => {
    refused();
    expect(await items()).toHaveLength(1);
    happens();
    expect(await items()).toEqual([]);
  });

  it('shows a dropped queue entry only when the head is known to be approved', async () => {
    refused({ reason: 'Cannot merge: no approval at the head' }, 'merge-queue');
    expect(await items()).toEqual([]);
    approved = true;
    expect(await items()).toHaveLength(1);
  });

  it('understands entries from before this change, which name no head', async () => {
    journal('merge.failed', { reason: 'Workspace does not exist' });
    expect(await items()).toHaveLength(1);
  });
});
