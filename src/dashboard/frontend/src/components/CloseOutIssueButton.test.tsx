import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeOutErrorMessage, CloseOutIssueButton } from './CloseOutIssueButton';
import { useDashboardStore } from '../lib/store';
import type { DerivedIssueState } from '../types';

describe('CloseOutIssueButton gate errors', () => {
  it('renders each unaccepted miss with its row number, title, and observed state', () => {
    expect(closeOutErrorMessage({
      error: 'Definition-of-Done gate blocked close-out',
      dodGate: {
        rows: [
          { num: 7, title: 'Deployed', observed: 'server build is stale', status: 'miss' },
          { num: 6, title: 'Verified on main', observed: 'accepted', status: 'miss', acceptedBy: {} },
        ],
      },
    })).toBe('Definition-of-Done gate blocked close-out\n7 Deployed: server build is stale');
  });
});

// PAN-7108 (WI-15, close-out-action-copy.ac2/ac3): the confirmation text
// matches what close-out actually does for a kept ticket.
const confirmMessages: string[] = [];
vi.mock('./DialogProvider', () => ({
  useConfirm: () => (opts: { message: string }) => { confirmMessages.push(opts.message); return Promise.resolve(false); },
}));

function seedDerived(extra: Partial<DerivedIssueState> = {}) {
  useDashboardStore.setState({
    derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'merged', ...extra } as DerivedIssueState },
  } as Parameters<typeof useDashboardStore.setState>[0]);
}

function renderButton() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CloseOutIssueButton issueId="PAN-1" />
    </QueryClientProvider>,
  );
}

describe('CloseOutIssueButton confirmation text', () => {
  afterEach(() => {
    confirmMessages.length = 0;
    useDashboardStore.setState({ derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('ac2: for a kept ticket, leaves the ticket open and never mentions closing the tracker issue', async () => {
    seedDerived({ ticket: { tracker: 'jira', status: 'QA', closedOut: false } });
    renderButton();
    fireEvent.click(screen.getByTestId('close-out-PAN-1'));
    await Promise.resolve();

    const message = confirmMessages.at(-1) ?? '';
    expect(message).toContain('Leave the ticket open: the tracker owns its status');
    expect(message).not.toContain('Close the tracker issue');
    expect(message).not.toContain('Apply the closed-out label');
  });

  it('ac3: for any other merged issue, renders the same text as before', async () => {
    seedDerived();
    renderButton();
    fireEvent.click(screen.getByTestId('close-out-PAN-1'));
    await Promise.resolve();

    const message = confirmMessages.at(-1) ?? '';
    expect(message).toContain('Close the tracker issue');
    expect(message).toContain('Apply the closed-out label');
    expect(message).not.toContain('Leave the ticket open');
  });
});
