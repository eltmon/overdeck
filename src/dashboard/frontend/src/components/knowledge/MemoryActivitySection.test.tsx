/** PAN-6033 WI-17a, PAN-8034 — Memory activity on the page Knowledge. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { MemoryObservation } from '@overdeck/contracts';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { useDashboardStore } from '../../lib/store';
import { MemoryActivitySection } from './MemoryActivitySection';

afterEach(() => {
  cleanup();
  useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE });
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

function renderActivity(observations: MemoryObservation[]) {
  const byIssue = Object.groupBy(observations, (observation) => observation.issueId!);
  useDashboardStore.setState({ observationsByIssueId: byIssue } as never);
  return render(<MemoryActivitySection />);
}

describe('MemoryActivitySection', () => {
  it('lists action observations newest first and leaves out the rest', () => {
    renderActivity([
      makeObservation({ id: 'ignored', timestamp: '2026-05-25T11:59:00.000Z', actionStatus: null, summary: 'Ignored' }),
      makeObservation({ id: 'old', timestamp: '2026-05-25T09:00:00.000Z', summary: 'Old summary' }),
      makeObservation({ id: 'new', timestamp: '2026-05-25T11:55:00.000Z', summary: 'New summary' }),
      makeObservation({ id: 'mid', timestamp: '2026-05-25T10:00:00.000Z', summary: 'Mid summary' }),
    ]);
    const rows = screen.getAllByTestId('memory-activity-row');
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
    const row = screen.getByTestId('memory-activity-row');
    expect(row).toHaveTextContent('PAN-1204 · workspace-3k8n');
    expect(row).toHaveTextContent('Verified Home route');
    const details = row.querySelector('details')!;
    fireEvent.click(within(details).getByText('Details'));
    expect(details.open).toBe(true);
    expect(details).toHaveTextContent('Read observationsByIssueId without parsing JSONL transcripts.');
    expect(details).toHaveTextContent('src/dashboard/frontend/src/pages/HomePage.tsx');
    expect(details).toHaveTextContent('home · memory');
  });

  it('shows three observations of all issues, and the rest behind a button', () => {
    renderActivity(Array.from({ length: 5 }, (_, i) => makeObservation({ id: `o${i}`, issueId: `PAN-${i}`, timestamp: `2026-05-25T0${i}:00:00.000Z`, summary: `Note ${i}` })));
    const notes = () => screen.getAllByText(/^Note/).map((note) => note.textContent);
    expect(notes()).toEqual(['Note 4', 'Note 3', 'Note 2']);
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }));
    expect(notes()).toHaveLength(5);
  });

  it('says when an entry appears while there is none', () => {
    renderActivity([]);
    expect(screen.getByTestId('memory-activity-section')).toHaveTextContent('Nothing yet. An entry appears here when an agent makes a change that is worth keeping.');
  });
});
