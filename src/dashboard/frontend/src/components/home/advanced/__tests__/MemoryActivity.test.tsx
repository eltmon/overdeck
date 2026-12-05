/** PAN-6033 WI-17a — Memory activity replaces the Activity Feed and links to the Feature registry. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryObservation } from '@overdeck/contracts';
import { captureNavigation } from './fixtures';
import { MemoryActivity, selectActionObservations } from '../MemoryActivity';

let nav: ReturnType<typeof captureNavigation> | null = null;
afterEach(() => {
  nav?.restore();
  nav = null;
  cleanup();
  vi.unstubAllGlobals();
});

function makeObservation(overrides: Partial<MemoryObservation> = {}): MemoryObservation {
  return {
    id: 'obs-1',
    timestamp: '2026-05-25T00:10:00.000Z',
    projectId: 'overdeck',
    workspaceId: 'feature-pan-1204',
    issueId: 'PAN-1204',
    runId: 'run-1',
    sessionId: 'session-1',
    agentRole: 'work',
    agentHarness: 'claude-code',
    gitBranch: 'feature/pan-1204',
    sourceTranscriptOffset: 1,
    actionStatus: 'Rendering workspace card',
    narrative: 'Narrative',
    summary: 'Summary',
    files: [],
    tags: [],
    tokens: { prompt: 1, completion: 1, total: 2 },
    model: 'stub-model',
    ...overrides,
  };
}

function renderActivity(observations: MemoryObservation[], registry: unknown = { entries: [] }) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(registry)));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryActivity observations={selectActionObservations({ 'PAN-1204': observations })} now={new Date('2026-05-25T12:00:00.000Z')} />
    </QueryClientProvider>,
  );
}

describe('MemoryActivity', () => {
  it('lists action observations newest first and leaves out the rest', () => {
    renderActivity([
      makeObservation({ id: 'ignored', timestamp: '2026-05-25T11:59:00.000Z', actionStatus: null, summary: 'Ignored' }),
      makeObservation({ id: 'old', timestamp: '2026-05-25T09:00:00.000Z', summary: 'Old summary' }),
      makeObservation({ id: 'new', timestamp: '2026-05-25T11:55:00.000Z', summary: 'New summary' }),
      makeObservation({ id: 'mid', timestamp: '2026-05-25T10:00:00.000Z', summary: 'Mid summary' }),
    ]);
    const rows = screen.getAllByTestId('home-memory-activity-row');
    expect(rows.map((r) => within(r).getByText(/summary$/).textContent)).toEqual(['New summary', 'Mid summary', 'Old summary']);
    expect(screen.queryByText('Ignored')).not.toBeInTheDocument();
  });

  it('shows identity in the row and narrative, files and tags in the disclosure', () => {
    renderActivity([makeObservation({
      issueId: 'PAN-1204',
      workspaceId: 'workspace-3k8n',
      actionStatus: 'Verified Home route',
      summary: 'Rendered Home verification coverage',
      narrative: 'Read observationsByIssueId without parsing JSONL transcripts.',
      files: ['src/dashboard/frontend/src/pages/HomePage.tsx'],
      tags: ['home', 'memory'],
    })]);
    const row = screen.getByTestId('home-memory-activity-row');
    expect(row).toHaveTextContent('PAN-1204 · workspace-3k8n');
    expect(row).toHaveTextContent('Verified Home route');
    const details = row.querySelector('details')!;
    fireEvent.click(within(details).getByText('Details'));
    expect(details.open).toBe(true);
    expect(details).toHaveTextContent('Read observationsByIssueId without parsing JSONL transcripts.');
    expect(details).toHaveTextContent('src/dashboard/frontend/src/pages/HomePage.tsx');
    expect(details).toHaveTextContent('home · memory');
  });

  it('counts the registry and links to the Knowledge page', async () => {
    nav = captureNavigation();
    renderActivity([], { entries: [{ featureId: 'a' }, { featureId: 'b' }] });
    expect(await screen.findByText('2 features in the registry')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Feature registry' }));
    expect(nav.paths).toEqual(['/knowledge']);
  });

  it('shows the empty state with no observations', () => {
    renderActivity([]);
    expect(screen.getByText('No actionable observations yet.')).toBeInTheDocument();
    expect(screen.getByTestId('home-memory-activity')).toBeInTheDocument();
  });
});
