/** PAN-7251: before the server's first scan of a project, its Pipeline never says that nothing is in flight. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../merge-train/train/MergeTrainLine', () => ({ MergeTrainLine: () => null }));

import { NO_ISSUES_IN_FLIGHT } from '../PipelineSection';
import { ProjectOverview } from '../ProjectOverview';
import type { ProjectScanGap } from '../projectScan';
import type { ProjectFeature } from '../ProjectTree/ProjectNode';

const feature = { issueId: 'PAN-7', title: 'Seven', projectName: 'overdeck', branch: 'feature/pan-7', status: 'running',
  stateLabel: 'In Progress', agentStatus: 'working', hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [] } as ProjectFeature;

/** 06:12 today, in the zone of the test machine. */
const KEPT_AT = new Date(new Date().setHours(6, 12, 0, 0)).toISOString();

function show(scan: ProjectScanGap | undefined, features: ProjectFeature[] = [], keptAt?: string, nextTryAt?: string) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ nodes: [], edges: [], books: [], totalCost: 0 })));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProjectOverview projectName="overdeck" projectKey="overdeck" features={features} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} scan={scan} keptAt={keptAt} nextTryAt={nextTryAt} />
    </QueryClientProvider>,
  );
  return { summary: screen.getByTestId('pipeline-summary').textContent, empty: screen.queryByTestId('pipeline-empty')?.textContent ?? null };
}

describe('ProjectOverview before the first scan', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('says that issues are loading', () => {
    const { summary, empty } = show('waiting');
    expect(summary).toBe('loading');
    expect(empty).toMatch(/^Loading issues\./);
  });

  it('says that the issues could not be read when the scan failed', () => {
    const { summary, empty } = show('failed');
    expect(summary).toBe('not known');
    expect(empty).toMatch(/could not be read/);
  });

  it('says what it waits for and until when, counts down, and shows what is known meanwhile (PAN-7499)', () => {
    vi.useFakeTimers({ now: new Date().setHours(6, 20, 0, 0) });
    try {
      const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1_000).toISOString(); // wall-clock-ok: the faked clock
      expect(show('waiting', [], undefined, inSeconds(40))).toEqual({ summary: 'waiting for GitHub, next try in 40 seconds', empty: 'Waiting for GitHub, next try in 40 seconds.' });
      act(() => { vi.advanceTimersByTime(39_000); });
      expect(screen.getByTestId('pipeline-summary').textContent).toBe('waiting for GitHub, next try in 1 second');
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(screen.getByTestId('pipeline-empty').textContent).toBe('Waiting for GitHub.');
      cleanup();
      expect(show('waiting', [feature], undefined, inSeconds(240)).summary).toMatch(/^1 building.* · waiting for GitHub, next try in 4 minutes$/);
      cleanup();
      expect(show('waiting', [], KEPT_AT, inSeconds(40)).empty).toBe('No issue in flight as of 06:12, waiting for GitHub, next try in 40 seconds.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says that a project was not read on purpose (PAN-7681)', () => {
    expect(show('deferred')).toEqual({ summary: 'not read yet', empty: 'Not read since the server started. Overdeck reads it when you open it.' });
    cleanup();
    expect(show('deferred', [], KEPT_AT)).toEqual({
      summary: 'nothing in flight · as of 06:12, read again when you open it', empty: 'No issue in flight as of 06:12, read again when you open it.',
    });
    cleanup();
    expect(show('deferred', [feature]).summary).toMatch(/^1 building.* · more not read yet$/);
  });

  it('counts what is known and says that it is not all', () => {
    const { summary, empty } = show('waiting', [feature]);
    expect(summary).toMatch(/^1 building.* · more may be loading$/);
    expect(empty).toBeNull();
  });

  it('shows the list from before the start with its time, and claims nothing about now', () => {
    const old = { ...feature, agentStatus: null, status: 'idle', kept: true as const };
    // The old row of an issue whose plan waited for approval: no decision follows from it.
    const plan = { ...old, issueId: 'PAN-8', stateLabel: 'In Review', pipelineBucket: 'planned_backlog' as const, hasPrd: true };
    const { summary, empty } = show('waiting', [old, plan], KEPT_AT);
    expect(summary).toBe('1 building · 1 in review · as of 06:12, being checked');
    expect(empty).toBeNull();
    const rows = screen.getAllByTestId('pipeline-row');
    expect(rows.map((row) => row.getAttribute('data-needs-you'))).toEqual(['false', 'false']);
    for (const row of rows) {
      expect(row).toHaveTextContent('not checked yet');
      expect(row).not.toHaveTextContent(/no agent|Stalled|Needs you/);
      expect(row.getAttribute('title')).toBe('in progress before the server started; not checked yet\nNo recorded activity');
    }
  });

  it('says so when the old list could not be checked, or had no issue', () => {
    expect(show('failed', [{ ...feature, agentStatus: null, kept: true }], KEPT_AT).summary).toMatch(/ · as of 06:12, could not be checked$/);
    cleanup();
    expect(show('waiting', [], KEPT_AT)).toEqual({
      summary: 'nothing in flight · as of 06:12, being checked', empty: 'No issue in flight as of 06:12, being checked.',
    });
  });

  it('says that a sleeping project was not read, or how old its list is (PAN-7684)', () => {
    const { summary, empty } = show('asleep');
    expect(summary).toBe('asleep');
    expect(empty).toMatch(/^This project is asleep/);
    cleanup();
    expect(show('asleep', [], KEPT_AT).summary).toBe('nothing in flight · as of 06:12, asleep');
  });

  it('says that nothing is in flight only after a scan', () => {
    const { summary, empty } = show(undefined);
    expect(summary).toBe('nothing in flight');
    expect(empty).toContain(NO_ISSUES_IN_FLIGHT);
  });
});
