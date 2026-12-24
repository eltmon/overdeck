/** PAN-7251: before the server's first scan of a project, its Pipeline never says that nothing is in flight. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../merge-train/train/MergeTrainLine', () => ({ MergeTrainLine: () => null }));

import { NO_ISSUES_IN_FLIGHT } from '../PipelineSection';
import { ProjectOverview } from '../ProjectOverview';
import type { ProjectFeature } from '../ProjectTree/ProjectNode';

const feature = { issueId: 'PAN-7', title: 'Seven', projectName: 'overdeck', branch: 'feature/pan-7', status: 'running',
  stateLabel: 'In Progress', agentStatus: 'working', hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [] } as ProjectFeature;

function show(scan: 'waiting' | 'failed' | undefined, features: ProjectFeature[] = []) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ nodes: [], edges: [], books: [], totalCost: 0 })));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProjectOverview projectName="overdeck" projectKey="overdeck" features={features} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} scan={scan} />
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

  it('counts what is known and says that it is not all', () => {
    const { summary, empty } = show('waiting', [feature]);
    expect(summary).toMatch(/^1 building.* · more may be loading$/);
    expect(empty).toBeNull();
  });

  it('says that nothing is in flight only after a scan', () => {
    const { summary, empty } = show(undefined);
    expect(summary).toBe('nothing in flight');
    expect(empty).toContain(NO_ISSUES_IN_FLIGHT);
  });
});
