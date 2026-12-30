import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useDashboardStore } from '../lib/store';
import { DialogProvider } from './DialogProvider';
import { MergeButton } from './MergeButton';

const seed = (derived: Record<string, unknown>) => useDashboardStore.setState({ derivedIssueStateByIssueId: derived } as Parameters<typeof useDashboardStore.setState>[0]);

afterEach(() => seed({}));

describe('the question before a merge', () => {
  it.each([
    [true, 'The change is approved and its checks passed.', /\bPR\b|pull request/i],
    [undefined, 'The PR is approved with green checks.', /The change is approved/],
  ])('names a pull request only when there is one (PAN-8021, stays local: %s)', async (staysLocal, says, saysNot) => {
    seed({ 'PAN-1': { issueId: 'PAN-1', state: 'ready', staysLocal } });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DialogProvider><MergeButton issueId="PAN-1" variant="inspector" /></DialogProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId('merge-btn'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(says);
    expect(dialog.textContent).not.toMatch(saysNot);
  });
});
