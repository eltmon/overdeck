/** PAN-6979 W3: the All workspaces page — Active/Finished tabs, the filter and row selection. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import type { WorkspaceRegistryRow } from '../frame/workspaceRows';
import { TicketWorkspacesPage } from './TicketWorkspacesPage';

function ticket(id: string, overrides: Partial<WorkspaceRegistryRow> = {}): WorkspaceRegistryRow {
  return { id, projectId: 'checkout-service', kind: 'issue', origin: 'pipeline', name: id, issueId: id.toUpperCase(), isFavorite: false, isArchived: false, title: null, lastAccessedAt: Date.now(), ...overrides };
}

const ROWS = [
  ticket('acme-1482', { title: 'Apple Pay at checkout', memberProjects: ['checkout-service', 'storefront-web'], pipeline: { state: 'in-review', landedCount: 1, requiredCount: 2, pr: { checks: 'red', reviewState: 'none', mergeable: false, merged: false } } }),
  ticket('acme-1490', { projectId: 'ledger-jobs', gathered: true, title: 'Retry failed refund webhooks', pipeline: { state: 'working' } }),
  ticket('acme-1400', { title: 'Old ticket', gathered: true, pipeline: { state: 'merged' } }),
  // PAN-7144: an ordinary one-project issue is not listed or counted.
  ticket('acme-1500', { title: 'Ordinary issue', memberProjects: ['checkout-service'], pipeline: { state: 'working' } }),
];

let onSelectWorkspace: ReturnType<typeof vi.fn>;

beforeEach(() => {
  onSelectWorkspace = vi.fn();
  useDashboardStore.setState({ issuesRaw: [] } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['workspace-registry'], ROWS);
  render(
    <QueryClientProvider client={client}>
      <TicketWorkspacesPage onSelectWorkspace={onSelectWorkspace} onNewWorkspace={vi.fn()} />
    </QueryClientProvider>,
  );
});

afterEach(() => cleanup());

describe('TicketWorkspacesPage (PAN-6979)', () => {
  it('counts Active and Finished in the tabs and lists the active rows with their needs', () => {
    expect(screen.getByTestId('ticket-workspaces-tab-active')).toHaveTextContent('Active · 2');
    expect(screen.getByTestId('ticket-workspaces-tab-finished')).toHaveTextContent('Finished · 1');
    const row = screen.getByTestId('ticket-workspaces-row-acme-1482');
    expect(within(row).getByText('Checks failing')).toBeInTheDocument();
    expect(row).toHaveTextContent('1 of 2');
    expect(screen.queryByTestId('ticket-workspaces-row-acme-1500')).toBeNull();
    expect(row).toHaveTextContent('checkout-service, storefront-web');
    fireEvent.click(screen.getByTestId('ticket-workspaces-tab-finished'));
    expect(screen.getByTestId('ticket-workspaces-row-acme-1400')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-workspaces-row-acme-1482')).toBeNull();
  });

  it('filters by project key and opens a row on Enter', () => {
    fireEvent.change(screen.getByTestId('ticket-workspaces-filter'), { target: { value: 'storefront' } });
    expect(screen.getByTestId('ticket-workspaces-row-acme-1482')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-workspaces-row-acme-1490')).toBeNull();
    fireEvent.keyDown(screen.getByTestId('ticket-workspaces-row-acme-1482'), { key: 'Enter' });
    expect(onSelectWorkspace).toHaveBeenCalledWith('acme-1482');
  });

  it('says the list could not be read instead of showing no tickets', async () => {
    cleanup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><TicketWorkspacesPage onSelectWorkspace={vi.fn()} onNewWorkspace={vi.fn()} /></QueryClientProvider>);
    expect(await screen.findByTestId('ticket-workspaces-error')).toHaveTextContent('Could not read the workspace list (HTTP 503)');
    expect(screen.queryByTestId('ticket-workspaces-empty')).toBeNull();
    vi.unstubAllGlobals();
  });
});
