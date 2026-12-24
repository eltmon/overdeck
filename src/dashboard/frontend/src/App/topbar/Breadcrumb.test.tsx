import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePanesStore } from '../../lib/panesStore';
import { resetDeckLayoutStore, useDeckLayoutStore } from '../../lib/deckLayoutStore';
import { presetLayout } from '../../lib/paneLayout';
import { Breadcrumb } from './Breadcrumb';

const PROJECTS = [{ key: 'od-registry', name: 'overdeck', path: '/p/overdeck' }];

function renderCrumb(ui: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(['registered-projects'], PROJECTS);
  queryClient.setQueryData(['workspace-registry'], []);
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

describe('Breadcrumb (PAN-5292 WI-E8)', () => {
  beforeEach(() => {
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input).includes('/api/registered-projects') ? Response.json(PROJECTS) : Response.json({})
    )));
  });

  afterEach(() => {
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
    vi.unstubAllGlobals();
  });

  it('reads the registered project name and the active pane label on the Command Deck, never the key', () => {
    const paneId = usePanesStore.getState().addPane('od-registry', { paneType: 'agent', label: 'Fort 3D' });
    expect(usePanesStore.getState().activePaneByWorkspace['od-registry']).toBe(paneId);

    renderCrumb(<Breadcrumb activeTab="command-deck" selectedProjectKey="od-registry" />);

    const crumb = screen.getByTestId('topbar-crumb');
    expect(crumb).toHaveTextContent('overdeck/Fort 3D');
    expect(crumb).not.toHaveTextContent('od-registry');
  });

  it('reads "Workspaces / <key>" on the page of an epic (PAN-7139)', () => {
    renderCrumb(<Breadcrumb activeTab="epic" selectedProjectKey={null} epicKey="ABC-12" />);
    expect(screen.getByTestId('topbar-crumb')).toHaveTextContent(/^Workspaces\/ABC-12$/);
  });

  it('falls back to Home when the deck has no active pane yet', () => {
    renderCrumb(<Breadcrumb activeTab="command-deck" selectedProjectKey="od-registry" />);
    expect(screen.getByTestId('topbar-crumb')).toHaveTextContent('overdeck/Home');
  });

  it('reads "No project / <pane>" on the No-project deck', () => {
    usePanesStore.getState().addPane('__no-project__', { paneType: 'terminal', label: 'Terminal' });
    renderCrumb(<Breadcrumb activeTab="command-deck" selectedProjectKey="__no-project__" />);
    expect(screen.getByTestId('topbar-crumb')).toHaveTextContent('No project/Terminal');
  });

  it('reads "All projects" on the Command Deck with no project selected', () => {
    renderCrumb(<Breadcrumb activeTab="command-deck" selectedProjectKey={null} />);
    expect(screen.getByTestId('topbar-crumb')).toHaveTextContent(/^All projects$/);
  });

  it('reads just "All projects" with no separator when the All deck has no active pane (PAN-5414)', () => {
    resetDeckLayoutStore();
    renderCrumb(<Breadcrumb activeTab="command-deck" selectedProjectKey="__all-projects__" />);
    const crumb = screen.getByTestId('topbar-crumb');
    expect(crumb.textContent).toMatch(/^All projects$/);
    expect(crumb.textContent).not.toContain('/');
  });

  it('reads "All projects / <pane>" in the All projects deck (PAN-5343 H-D4)', () => {
    resetDeckLayoutStore();
    usePanesStore.getState().addPane('__all-projects__', { paneType: 'agent', label: 'Fix the build', conversationId: 'c1' });
    renderCrumb(<Breadcrumb activeTab="command-deck" selectedProjectKey="__all-projects__" />);
    expect(screen.getByTestId('topbar-crumb')).toHaveTextContent(/^All projects\/Fix the build$/);
  });

  it('reads "All projects / N conversations side by side" for a split All deck (PAN-5343 H-D4)', () => {
    resetDeckLayoutStore();
    usePanesStore.getState().addPane('__all-projects__', { paneType: 'agent', label: 'Fix the build', conversationId: 'c1' });
    useDeckLayoutStore.getState().setLayout('__all-projects__', presetLayout(['a', 'b', 'c'], 3));
    renderCrumb(<Breadcrumb activeTab="command-deck" selectedProjectKey="__all-projects__" />);
    expect(screen.getByTestId('topbar-crumb')).toHaveTextContent(/^All projects\/3 conversations side by side$/);
    resetDeckLayoutStore();
    localStorage.clear();
  });

  it('shows only the page title on other routes', () => {
    renderCrumb(<Breadcrumb activeTab="flywheel" selectedProjectKey="od-registry" />);
    expect(screen.getByTestId('topbar-crumb')).toHaveTextContent(/^Flywheel$/);
  });

  it('hides the crumb below md (PAN-5585, PAN-6977)', () => {
    const { unmount } = renderCrumb(<Breadcrumb activeTab="flywheel" selectedProjectKey="od-registry" />);
    expect(screen.getByTestId('topbar-crumb')).toHaveClass('max-md:hidden');
    unmount();

    usePanesStore.getState().addPane('__no-project__', { paneType: 'terminal', label: 'Terminal' });
    renderCrumb(<Breadcrumb activeTab="command-deck" selectedProjectKey="__no-project__" />);
    expect(screen.getByTestId('topbar-crumb')).toHaveClass('max-md:hidden');
  });

  it('holds the full deck crumb in its tooltip, and lets the tab name give way first (PAN-6977)', () => {
    renderCrumb(<Breadcrumb activeTab="command-deck" selectedProjectKey="od-registry" />);
    const crumb = screen.getByTestId('topbar-crumb');
    expect(crumb).toHaveAttribute('title', 'overdeck / Home');
    expect(screen.getByText('overdeck')).toHaveClass('min-w-0', 'truncate');
    expect(screen.getByText('Home')).toHaveClass('min-w-[2.25rem]', 'shrink-[9999]', 'truncate');
  });

  // ── PAN-6385: crumb follows the active conversation's project ──────────────
  describe('conversation-pane project (PAN-6385)', () => {
    function renderCrumbWithConversations(
      ui: React.ReactElement,
      conversations: Array<{ name: string; cwd: string; projectKey: string | null }> | null,
      opts: { projectsReject?: boolean } = {},
    ) {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      if (opts.projectsReject) {
        queryClient.setQueryData(['registered-projects'], undefined);
      } else {
        queryClient.setQueryData(['registered-projects'], PROJECTS);
      }
      queryClient.setQueryData(['workspace-registry'], []);
      if (conversations) queryClient.setQueryData(['conversations'], conversations);
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/api/registered-projects')) {
          return opts.projectsReject ? new Response(null, { status: 500 }) : Response.json(PROJECTS);
        }
        if (String(input).includes('/api/conversations')) return Response.json(conversations ?? []);
        return Response.json({});
      }));
      return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
    }

    it('reads the moved conversation\'s project on the No-project deck', () => {
      usePanesStore.getState().addPane('__no-project__', { paneType: 'agent', label: 'New conversation', conversationId: 'c-moved' });
      renderCrumbWithConversations(
        <Breadcrumb activeTab="command-deck" selectedProjectKey="__no-project__" />,
        [{ name: 'c-moved', cwd: '/p', projectKey: 'od-registry' }],
      );
      expect(screen.getByTestId('topbar-crumb')).toHaveTextContent('overdeck/New conversation');
    });

    it('reads "No project" for an agent pane whose conversation has no project', () => {
      usePanesStore.getState().addPane('od-registry', { paneType: 'agent', label: 'Fort 3D', conversationId: 'c-unscoped' });
      renderCrumbWithConversations(
        <Breadcrumb activeTab="command-deck" selectedProjectKey="od-registry" />,
        [{ name: 'c-unscoped', cwd: '/tmp/x', projectKey: null }],
      );
      expect(screen.getByTestId('topbar-crumb')).toHaveTextContent('No project/Fort 3D');
    });

    it('falls back to the deck label for an agent pane whose conversation is not in the list', () => {
      usePanesStore.getState().addPane('od-registry', { paneType: 'agent', label: 'Fort 3D', conversationId: 'c-unknown' });
      renderCrumbWithConversations(
        <Breadcrumb activeTab="command-deck" selectedProjectKey="od-registry" />,
        [],
      );
      expect(screen.getByTestId('topbar-crumb')).toHaveTextContent('overdeck/Fort 3D');
    });

    it('falls back to "No project" when registered projects fail to load', () => {
      usePanesStore.getState().addPane('__no-project__', { paneType: 'agent', label: 'New conversation', conversationId: 'c-moved' });
      renderCrumbWithConversations(
        <Breadcrumb activeTab="command-deck" selectedProjectKey="__no-project__" />,
        [{ name: 'c-moved', cwd: '/p', projectKey: 'od-registry' }],
        { projectsReject: true },
      );
      expect(screen.getByTestId('topbar-crumb')).toHaveTextContent('No project/New conversation');
    });
  });

  describe('passive conversations read (PAN-6485)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    function conversationFetches(): number {
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      return fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/conversations')).length;
    }

    function renderWithClient(ui: React.ReactElement, conversations?: unknown[]) {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      queryClient.setQueryData(['registered-projects'], PROJECTS);
      queryClient.setQueryData(['workspace-registry'], []);
      if (conversations) queryClient.setQueryData(['conversations'], conversations);
      return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
    }

    it('does not fetch /api/conversations for a non-conversation pane and never polls it', async () => {
      vi.useFakeTimers();
      usePanesStore.getState().addPane('od-registry', { paneType: 'terminal', label: 'Terminal' });
      const first = renderWithClient(<Breadcrumb activeTab="command-deck" selectedProjectKey="od-registry" />);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(conversationFetches()).toBe(0);
      first.unmount();

      usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
      usePanesStore.getState().addPane('od-registry', { paneType: 'agent', label: 'Fort 3D', conversationId: 'c1' });
      renderWithClient(
        <Breadcrumb activeTab="command-deck" selectedProjectKey="od-registry" />,
        [{ name: 'c1', cwd: '/p/overdeck', projectKey: 'od-registry' }],
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(conversationFetches()).toBe(0);
      expect(screen.getByTestId('topbar-crumb')).toHaveTextContent('overdeck/Fort 3D');
    });
  });
});
