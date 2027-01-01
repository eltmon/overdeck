/** PAN-7616: approved at head, tests left and when they passed, by both loaders and without the merge gate's answer. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DerivedIssueState, DerivedPrState } from '@overdeck/contracts';
import { Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({ path: '' }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../projects.js')>(),
  resolveProjectFromIssueSync: () => ({ projectKey: 'demo', projectPath: project.path }),
}));
vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import { appendPipelineEntry, type PipelineJournalEntryType } from '../../cloister/pipeline-journal.js';
import { deriveIssueState, loadIssueStateFacts, loadIssueStatesForProject, prFromGhRow } from '../derived-issue-state.js';
import { checksLeft, checksPassedAt, combinedCheckNumbers, derivedPr } from '../derived-pr-facts.js';
import type { GhPrRow } from '../pr-listing.js';

const HEAD = 'a'.repeat(40);
const passed = (minute: number) => ({ name: `job ${minute}`, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: `2026-12-27T10:${String(minute).padStart(2, '0')}:00Z` });
const running = (name: string) => ({ name, status: 'IN_PROGRESS', conclusion: '', completedAt: '0001-01-01T00:00:00Z' });

describe('the facts of an approved pull request', () => {
  let workspace: string;
  let row: GhPrRow;
  let gate: boolean | undefined;

  const journal = (type: PipelineJournalEntryType, data: Record<string, unknown>) => appendPipelineEntry(workspace, { type, issueId: 'PAN-1', data });
  /** Both loaders, which must agree. */
  const state = async (): Promise<DerivedIssueState> => {
    const issue = { open: true, labels: [] };
    const deps = {
      panes: [], issue, readBranch: async () => null, approvalAtHead: () => gate, isDeftPipeline: async () => false,
      readWorkStart: () => null, readPrOutsidePipeline: (async () => undefined) as never,
    };
    const alone = deriveIssueState(await loadIssueStateFacts('PAN-1', { ...deps, readPr: async () => prFromGhRow(row) }));
    const batch = (await loadIssueStatesForProject(project.path, ['PAN-1'], { ...deps, issues: { 'PAN-1': issue }, listPullRequests: async () => [row] })).get('PAN-1')!;
    expect(batch.pr).toEqual(alone.pr);
    expect(batch.state).toBe(alone.state);
    return alone;
  };

  beforeEach(() => {
    project.path = mkdtempSync(join(tmpdir(), 'pan-pr-facts-'));
    workspace = join(project.path, 'workspaces', 'feature-pan-1');
    mkdirSync(join(workspace, '.overdeck'), { recursive: true });
    gate = undefined;
    row = {
      number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN', headRefName: 'feature/pan-1', headRefOid: HEAD, mergeable: 'MERGEABLE',
      statusCheckRollup: [passed(1), passed(9), passed(4)],
    };
  });
  afterEach(() => { rmSync(project.path, { recursive: true, force: true }); });

  it('count the 2 of 28 checks that still run', async () => {
    gate = true;
    row = { ...row, statusCheckRollup: [...Array.from({ length: 26 }, (_, index) => passed(index)), running('a'), running('b')] };
    const { pr } = await state();
    expect(pr).toMatchObject({ approvedAtHead: true, checksLeft: 2 });
    expect(pr).not.toHaveProperty('checksPassedAt');
    expect(Schema.decodeUnknownSync(DerivedPrState)(pr)).toEqual(pr);
  });

  it('come from the journal when the gate has no answer, and never make the issue ready', async () => {
    journal('review.verdict', { verdict: 'APPROVED', headSha: HEAD.slice(0, 8) });
    const derived = await state();
    expect(derived.state).toBe('in-review');
    expect(derived.pr).toMatchObject({ approvedAtHead: true, checksLeft: 0, checksPassedAt: Date.parse('2026-12-27T10:09:00Z') });
    gate = true;
    expect((await state()).state).toBe('ready');
  });

  it('come from an approval that was carried to the present head', async () => {
    journal('review.verdict', { verdict: 'APPROVED', headSha: 'b'.repeat(8) });
    journal('review.approval-carried', { from: 'b'.repeat(40), to: HEAD });
    const derived = await state();
    expect(derived.state).toBe('in-review');
    expect(derived.pr?.approvedAtHead).toBe(true);
  });

  it.each<[string, () => void]>([
    ['the verdict is for an older head', () => journal('review.verdict', { verdict: 'APPROVED', headSha: 'b'.repeat(8) })],
    ['the newest verdict asks for changes', () => {
      journal('review.verdict', { verdict: 'APPROVED', headSha: HEAD.slice(0, 8) });
      journal('review.verdict', { verdict: 'CHANGES_REQUESTED', headSha: HEAD.slice(0, 8) });
    }],
    ['the verdict names no head', () => journal('review.verdict', { verdict: 'APPROVED' })],
    ['GitHub says that changes are requested', () => {
      journal('review.verdict', { verdict: 'APPROVED', headSha: HEAD.slice(0, 8) });
      row = { ...row, reviewDecision: 'CHANGES_REQUESTED' };
    }],
    ['it is merged', () => {
      journal('review.verdict', { verdict: 'APPROVED', headSha: HEAD.slice(0, 8) });
      row = { ...row, state: 'MERGED', mergedAt: '2026-12-27T12:00:00Z' };
    }],
  ])('are absent when %s', async (_, happens) => {
    happens();
    const { pr } = await state();
    expect(pr).toBeDefined();
    for (const fact of ['approvedAtHead', 'checksLeft', 'checksPassedAt']) expect(pr).not.toHaveProperty(fact);
  });

  it('leave out the numbers while nobody read the checks', async () => {
    gate = true;
    const { statusCheckRollup: _, ...unread } = row;
    row = unread;
    const { pr } = await state();
    expect(pr?.approvedAtHead).toBe(true);
    expect(pr).not.toHaveProperty('checksLeft');
  });
});

describe('check rows', () => {
  it('have an end only when they are green and a row says when', () => {
    expect(checksPassedAt([])).toBeUndefined();
    expect(checksPassedAt([passed(1), { ...passed(2), conclusion: 'FAILURE' }])).toBeUndefined();
    expect(checksPassedAt([{ context: 'legacy', state: 'SUCCESS' }])).toBeUndefined();
    expect(checksPassedAt([{ name: 'x', status: 'completed', conclusion: 'success', completedAt: '2026-12-27T10:00:00Z' }])).toBe(Date.parse('2026-12-27T10:00:00Z'));
  });

  it('count a commit status that is pending or expected', () => {
    expect(checksLeft([{ context: 'a', state: 'PENDING' }, { context: 'b', state: 'expected' }, { context: 'c', state: 'SUCCESS' }, { name: 'd', status: 'QUEUED' }])).toBe(3);
  });

  it('of several member pull requests add up, and are not known when one is not', () => {
    expect(combinedCheckNumbers([{ checksLeft: 1 }, { checksLeft: 2, checksPassedAt: 5 }])).toEqual({ checksLeft: 3, checksPassedAt: undefined });
    expect(combinedCheckNumbers([{ checksLeft: 0, checksPassedAt: 9 }, { checksLeft: 0, checksPassedAt: 5 }])).toEqual({ checksLeft: 0, checksPassedAt: 9 });
    expect(combinedCheckNumbers([{ checksLeft: 1 }, {}]).checksLeft).toBeUndefined();
  });
});

describe('the addresses of the open pull requests (PAN-8036)', () => {
  const API = 'https://github.com/o/api/pull/7';
  const WEB = 'https://gitlab.example.com/o/web/-/merge_requests/9';
  const loaded = { url: API, number: 7, reviewState: 'approved' as const, checks: 'green' as const, mergeable: true, merged: false };
  const heads = [{ headSha: 'a', url: API }, { headSha: 'b', url: WEB }];

  it('come from the members of a polyrepo issue or of a spanning one', () => {
    const fromHeads = derivedPr({ ...loaded, openHeads: heads }, false);
    expect(fromHeads.openPrUrls).toEqual([API, WEB]);
    expect(Schema.decodeUnknownSync(DerivedPrState)(fromHeads)).toEqual(fromHeads);
    expect(derivedPr({ ...loaded, openPrUrls: [API, WEB] }, false).openPrUrls).toEqual([API, WEB]);
  });

  it('are absent for one pull request and for a merged one', () => {
    expect(derivedPr(loaded, true)).not.toHaveProperty('openPrUrls');
    expect(derivedPr({ ...loaded, openHeads: heads.slice(0, 1) }, true)).not.toHaveProperty('openPrUrls');
    expect(derivedPr({ ...loaded, merged: true, openHeads: heads }, true)).not.toHaveProperty('openPrUrls');
  });
});
