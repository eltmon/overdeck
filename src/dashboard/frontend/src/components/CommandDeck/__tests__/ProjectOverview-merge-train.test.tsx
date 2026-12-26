/**
 * PAN-4753 WI-12, PAN-6397 FR-14: the project Home shows that project's
 * merge train as one line inside the Pipeline card, after the lanes and
 * before the backlog, and no full merge train card.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../merge-train/train/MergeTrainLine', () => ({
  MergeTrainLine: ({ projectKey, onNavigateIssue }: { projectKey: string; onNavigateIssue?: (id: string) => void }) => (
    <button
      type="button"
      id="merge-train"
      data-testid="merge-train-line"
      data-project={projectKey}
      onClick={() => onNavigateIssue?.('PAN-7')}
    />
  ),
}));
vi.mock('../../merge-train/train/MergeTrain', () => ({
  MergeTrain: () => <div data-testid="merge-train-component" />,
}));

import { ProjectOverview } from '../ProjectOverview';
import type { ProjectFeature } from '../ProjectTree/ProjectNode';

const feature = { issueId: 'PAN-7', title: 'Seven', projectName: 'overdeck', branch: 'feature/pan-7', status: 'open',
  stateLabel: 'Todo', agentStatus: 'running', hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [] } as ProjectFeature;

function renderOverview(props: { projectKey?: string; onOpenIssue?: (id: string) => void }) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/backlog/sequence') return Response.json({ nodes: [], edges: [] });
    if (url === '/api/orders') return Response.json({ books: [] });
    return Response.json({ totalCost: 0 });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ProjectOverview
        projectName="overdeck"
        projectKey={props.projectKey}
        features={[feature]}
        issueCosts={{}}
        onOpenIssue={props.onOpenIssue ?? (() => {})}
        issuePrefixes={['PAN']}
      />
    </QueryClientProvider>,
  );
}

describe('ProjectOverview merge train line (PAN-6397 FR-14)', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('renders the line for this project inside the card, after the lanes, and no full card', () => {
    renderOverview({ projectKey: 'overdeck' });
    const line = screen.getByTestId('merge-train-line');
    expect(line).toHaveAttribute('data-project', 'overdeck');
    const section = screen.getByTestId('pipeline-section');
    expect(section.contains(line)).toBe(true);
    const lanes = section.querySelectorAll('[data-phase-group]');
    const lastLane = lanes[lanes.length - 1]!;
    expect(lastLane.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId('merge-train-component')).toBeNull();
  });

  it('opens the issue through onOpenIssue', () => {
    const onOpenIssue = vi.fn();
    renderOverview({ projectKey: 'overdeck', onOpenIssue });
    fireEvent.click(screen.getByTestId('merge-train-line'));
    expect(onOpenIssue).toHaveBeenCalledWith('PAN-7');
  });

  it('renders no line without a project key', () => {
    renderOverview({});
    expect(screen.queryByTestId('merge-train-line')).toBeNull();
  });
});
