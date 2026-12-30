import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { IssueOpener } from '../IssueOpener';
import { TrackerButton } from '../TrackerButton';

let leave: () => void;
beforeEach(() => {
  leave = registerDrawerHost();
  window.history.replaceState(null, '', '/resources');
  useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } });
});
afterEach(() => leave());

it('opens the drawer and does not click the row around it; the tracker has its own link', () => {
  const onRow = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <div onClick={onRow}>
        <IssueOpener issueId="PAN-7" trackerUrl="https://example.com/7" />
        <TrackerButton issueId="PAN-7" url="https://example.com/7" />
        <TrackerButton issueId="ZZZ-7" />
      </div>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'PAN-7' }));
  expect(useDashboardStore.getState().drawer).toMatchObject({ issueId: 'PAN-7', trackerUrl: 'https://example.com/7' });
  expect(window.location.pathname).toBe('/resources');

  const links = screen.getAllByRole('link');
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAccessibleName('Open PAN-7 on its tracker');
  fireEvent.click(links[0]!);
  expect(onRow).not.toHaveBeenCalled();
});
