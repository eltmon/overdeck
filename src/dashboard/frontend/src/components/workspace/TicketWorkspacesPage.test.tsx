/** PAN-6979 W3: the All workspaces page — Active/Finished tabs, the filter and row selection. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDrawerHost } from '../../lib/openIssue';
import { useDashboardStore } from '../../lib/store';
import { summary } from '../epics/__tests__/epicFixtures';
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
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
  useDashboardStore.setState({ issuesRaw: [] } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['workspace-registry'], ROWS);
  client.setQueryData(['epics'], []);
  // The project list is read and no project owns ACME. While it is not read, Folder waits for it (PAN-8079).
  client.setQueryData(['registered-projects'], []);
  render(
    <QueryClientProvider client={client}>
      <TicketWorkspacesPage onSelectWorkspace={onSelectWorkspace} onNewWorkspace={vi.fn()} />
    </QueryClientProvider>,
  );
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('TicketWorkspacesPage (PAN-6979)', () => {
  it('counts Active and Finished in the tabs and lists the active rows with their needs', () => {
    expect(screen.getByTestId('ticket-workspaces-tab-active')).toHaveTextContent('Active · 2');
    expect(screen.getByTestId('ticket-workspaces-tab-finished')).toHaveTextContent('Finished · 1');
    const row = screen.getByTestId('ticket-workspaces-row-acme-1482');
    expect(within(row).getByText('In review')).toBeInTheDocument();
    expect(row).toHaveTextContent('1 of 2');
    expect(screen.queryByTestId('ticket-workspaces-row-acme-1500')).toBeNull();
    expect(row).toHaveTextContent('checkout-service, storefront-web');
    fireEvent.click(screen.getByTestId('ticket-workspaces-tab-finished'));
    expect(screen.getByTestId('ticket-workspaces-row-acme-1400')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-workspaces-row-acme-1482')).toBeNull();
  });

  it('filters by project key, opens the drawer of a row, and its folder from the button', () => {
    const unregister = registerDrawerHost();
    const drawer = () => useDashboardStore.getState().drawer.issueId;
    const close = () => act(() => useDashboardStore.getState().closeIssue());
    fireEvent.change(screen.getByTestId('ticket-workspaces-filter'), { target: { value: 'storefront' } });
    expect(screen.getByTestId('ticket-workspaces-row-acme-1482')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-workspaces-row-acme-1490')).toBeNull();
    const row = screen.getByTestId('ticket-workspaces-row-acme-1482');
    for (const open of [() => fireEvent.keyDown(row, { key: 'Enter' }), () => fireEvent.click(row), () => fireEvent.click(screen.getByTestId('ticket-workspaces-card-acme-1482'))]) {
      open();
      expect(drawer()).toBe('ACME-1482');
      close();
    }
    // PAN-8072: the number, the title and the card are links; the row takes the focus, so those in it are no tab stops.
    const links = within(row).getAllByRole('link');
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link).toHaveAttribute('href', '/issues/ACME-1482');
      expect(link).toHaveAttribute('tabindex', '-1');
      fireEvent.click(link);
      expect(drawer()).toBe('ACME-1482');
      close();
    }
    expect(screen.getByTestId('ticket-workspaces-card-acme-1482')).toHaveAttribute('href', '/issues/ACME-1482');
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    const page = within(row).getByRole('button', { name: 'Open the folder of ACME-1482' });
    fireEvent.keyDown(page, { key: 'Enter' });
    fireEvent.click(page);
    // No registered project owns ACME here, so the folder is a tab of the drawer (PAN-8030).
    expect(useDashboardStore.getState().drawer).toMatchObject({ issueId: 'ACME-1482', tab: 'folder' });
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    close();
    unregister();
  });

  describe('epics (PAN-7139)', () => {
    const shown = () => screen.queryAllByTestId(/^ticket-workspaces-epic-/).map((row) => row.dataset.testid!.replace('ticket-workspaces-epic-', ''));
    function renderWithEpics(rows: WorkspaceRegistryRow[], keys: string[], finished: string[] = []) {
      cleanup();
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      client.setQueryData(['workspace-registry'], rows);
      client.setQueryData(['conversations'], []);
      client.setQueryData(['epics'], [...keys, ...finished].map((key) => summary(key, { finished: finished.includes(key) })));
      render(<QueryClientProvider client={client}><TicketWorkspacesPage onSelectWorkspace={vi.fn()} onNewWorkspace={vi.fn()} /></QueryClientProvider>);
    }
    afterEach(() => {
      cleanup();
      vi.unstubAllGlobals();
      window.history.replaceState(null, '', '/');
    });

    it('lists every kept epic in the tab it belongs to, filters them, and opens one', () => {
      renderWithEpics(ROWS, ['E-1', 'E-2', 'E-3', 'E-4', 'E-5'], ['E-6']);
      expect(shown()).toEqual(['E-1', 'E-2', 'E-3', 'E-4', 'E-5']);
      expect(screen.getByTestId('ticket-workspaces-epic-E-1')).toHaveTextContent('E-1Epic E-1EpicIn progress');
      expect(screen.getByTestId('ticket-workspaces-row-acme-1482')).toBeInTheDocument();
      fireEvent.change(screen.getByTestId('ticket-workspaces-filter'), { target: { value: 'epic e-4' } });
      expect(shown()).toEqual(['E-4']);
      fireEvent.change(screen.getByTestId('ticket-workspaces-filter'), { target: { value: '' } });
      fireEvent.click(screen.getByTestId('ticket-workspaces-tab-finished'));
      expect(shown()).toEqual(['E-6']);
      fireEvent.click(screen.getByTestId('ticket-workspaces-epic-E-6'));
      expect(window.location.pathname).toBe('/epics/E-6');
    });

    it('says that a tab is empty only when it has neither an epic nor a ticket', () => {
      renderWithEpics([], ['E-1']);
      expect(screen.queryByTestId('ticket-workspaces-empty')).toBeNull();
      fireEvent.click(screen.getByTestId('ticket-workspaces-tab-finished'));
      expect(screen.getByTestId('ticket-workspaces-empty')).toHaveTextContent('No finished workspaces yet.');
    });

    it('opens any ticket key as an epic, and nothing for an empty field', () => {
      const form = screen.getByTestId('ticket-workspaces-open-epic');
      fireEvent.click(within(form).getByRole('button', { name: 'Open' }));
      expect(window.location.pathname).toBe('/');
      fireEvent.change(within(form).getByLabelText('Open a ticket as an epic'), { target: { value: ' ferry-200 ' } });
      fireEvent.click(within(form).getByRole('button', { name: 'Open' }));
      expect(window.location.pathname).toBe('/epics/FERRY-200');
    });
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
