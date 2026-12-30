import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import { DialogProvider } from '../DialogProvider';
import { IssueStartProblem } from './IssueStartProblem';
import { IssueTitleRow } from './IssueTitleRow';

// PAN-8025: a start that failed says why under the title, with the report, also when this page never sent it.

const FAILED = { phase: 'failed', step: 'work', reason: 'Workspace creation failed: git worktree add', at: '2026-12-29T10:00:00.000Z' };

function renderHeader(derived: Record<string, unknown>) {
  useDashboardStore.setState({
    ...INITIAL_READ_MODEL_STATE,
    issuesRaw: [{ id: 'issue-pan-1', identifier: 'PAN-1', title: 'Remember the project', status: 'Todo', labels: [], hasPlan: true, hasTasks: true }],
    derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', ...derived } },
  } as never);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider>
        <IssueTitleRow issueId="PAN-1" title="Remember the project" titleStatus="ready" agents={[]} actions={null} notice={<IssueStartProblem issueId="PAN-1" />} />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

describe('IssueStartProblem', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async () => Response.json({}))); });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('stands under the title and offers the report that its next step names', () => {
    renderHeader({ state: 'planned', start: FAILED });
    const line = screen.getByRole('alert');
    expect(line).toHaveTextContent("The start failed: Overdeck could not prepare the code. Start again. If it fails again, read the report on the issue's page.");
    expect(screen.getByRole('heading', { name: 'Remember the project' }).compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByText('Read the report').closest('details')).toHaveTextContent('git worktree add');
  });

  it.each([
    ['no start failed', { state: 'planned' }],
    ['its work is in review by now', { state: 'in-review', start: FAILED }],
  ])('says nothing when %s', (_, derived) => {
    renderHeader(derived);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Read the report')).toBeNull();
  });
});
