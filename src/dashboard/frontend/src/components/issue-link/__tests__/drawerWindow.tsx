/** PAN-8088: a window with the issue drawer and one own project, for the tests of the places that show a tracker link. */
import type { ReactElement } from 'react';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { onTestFinished, vi } from 'vitest';

import { IssueDrawerAvailableContext } from '../../drawer/issueDrawerAvailableContext';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';

export const OWN_ISSUE_URL = 'https://github.com/eltmon/overdeck/issues/8020';

const PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', path: '/p', linearTeam: 'PAN', issuePrefixes: ['PAN'], githubRepo: 'eltmon/overdeck', tracker: 'github', issueTracker: 'github' },
];

/** Renders `ui` as the main layout does, and returns the spy of the store's `openIssue`. */
export function renderWithDrawer(ui: ReactElement) {
  const original = useDashboardStore.getState().openIssue;
  const openIssue = vi.fn();
  useDashboardStore.setState({ openIssue });
  const unregister = registerDrawerHost();
  onTestFinished(() => {
    unregister();
    useDashboardStore.setState({ openIssue: original });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['registered-projects'], PROJECTS);
  render(
    <QueryClientProvider client={client}>
      <IssueDrawerAvailableContext.Provider value>{ui}</IssueDrawerAvailableContext.Provider>
    </QueryClientProvider>,
  );
  return openIssue;
}
