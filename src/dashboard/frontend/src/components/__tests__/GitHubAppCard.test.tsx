/** PAN-6896 WI-15: the Needs-you card for a GitHub App that lacks something. */
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GitHubAppView } from '@overdeck/contracts';
import { expect, it, vi } from 'vitest';

vi.mock('../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({})) }));

import type { Decision } from '../../lib/useDecisions';
import { GitHubAppCard } from '../GitHubAppCard';

const permissionsUrl = 'https://github.com/settings/apps/overdeck-octo/permissions';
const reviewUrl = 'https://github.com/settings/installations/2';

it('names each missing row with its reason and links to both pages', () => {
  const githubApp = {
    state: 'connected',
    check: {
      checkedAt: '2026-12-20T00:00:00.000Z', slug: 'overdeck-octo', permissionsUrl, error: null,
      missing: [
        { kind: 'permission', name: 'issues', label: 'Issues', access: 'write', tier: 'required', reason: 'Overdeck reads your issues.', current: null },
        { kind: 'event', name: 'push', label: 'Push', access: null, tier: 'required', reason: 'Overdeck sees new commits.', current: null },
      ],
      installations: [
        { id: '1', account: 'octo', missing: [], reviewUrl: 'https://github.com/settings/installations/1' },
        { id: '2', account: 'acme', reviewUrl, missing: [{ kind: 'permission', name: 'checks', label: 'Checks', access: 'write', tier: 'required', reason: 'Overdeck posts a check.', current: 'read' }] },
      ],
    },
  } as unknown as GitHubAppView;
  const decision: Decision = {
    id: 'github-app', source: 'agent', label: 'GitHub App needs an update', kinds: ['githubAppIncomplete'], since: '', blocking: false, githubApp,
  };
  render(<QueryClientProvider client={new QueryClient()}><GitHubAppCard decision={decision} /></QueryClientProvider>);
  for (const text of ['GitHub App needs an update', 'Issues', 'Push', 'Checks']) expect(screen.getByText(text)).toBeInTheDocument();
  for (const reason of ['Overdeck reads your issues.', 'Overdeck sees new commits.', 'Overdeck posts a check.']) {
    expect(screen.getByText(new RegExp(reason))).toBeInTheDocument();
  }
  expect(screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
    ["Open the App's permissions", permissionsUrl],
    ['Accept on acme', reviewUrl],
  ]);
  expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
});

it('settings-optional.ac3: shows the required rows and not an optional one, even when both are missing', () => {
  const githubApp = {
    state: 'connected',
    check: {
      checkedAt: '2026-12-20T00:00:00.000Z', slug: 'overdeck-octo', permissionsUrl, error: null,
      missing: [{ kind: 'permission', name: 'issues', label: 'Issues', access: 'read', tier: 'required', reason: 'Overdeck reads your issues.', current: null }],
      optionalMissing: [{ kind: 'permission', name: 'checks', label: 'Checks', access: 'write', tier: 'optional', reason: 'Overdeck also shows a check.', current: null }],
      installations: [],
    },
  } as unknown as GitHubAppView;
  const decision: Decision = {
    id: 'github-app', source: 'agent', label: 'GitHub App needs an update', kinds: ['githubAppIncomplete'], since: '', blocking: false, githubApp,
  };
  render(<QueryClientProvider client={new QueryClient()}><GitHubAppCard decision={decision} /></QueryClientProvider>);
  expect(screen.getByText('Issues')).toBeInTheDocument();
  expect(screen.queryByTestId('github-app-optional')).not.toBeInTheDocument();
  expect(screen.queryByText(/Overdeck also shows a check/)).not.toBeInTheDocument();
});
