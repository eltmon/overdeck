/**
 * PAN-5293 WI-16: the left column shell, and the deck dialogs it mounts.
 */
import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEFT_COLUMN_COLLAPSED_KEY, LEFT_COLUMN_WIDTH_KEY, LeftColumn, OPEN_LEFT_COLUMN_EVENT,
} from '../LeftColumn';
import { DeckDialogsHost } from '../deck/DeckDialogsHost';
import { TestDeckNavigationProvider, type DeckNavigationCall } from '../deck/deckNavigation';
import { installShortcutListener, resetShortcutsForTests } from '../../../lib/shortcuts/registry';
import { useWorkDockStore } from '../../dock/workDockStore';
import { useDashboardStore } from '../../../lib/store';
import { mixedSnapshot } from '../../plan-usage/__tests__/fixtures';

vi.mock('../ConversationsSection', () => ({ ConversationsSection: () => <div data-testid="stub-conversations" /> }));
vi.mock('../IssuesSection', () => ({ IssuesSection: () => <div data-testid="stub-issues" /> }));
vi.mock('../WorkspacesSection', () => ({ WorkspacesSection: () => <div data-testid="stub-workspaces" /> }));
vi.mock('../LeftColumnFooter', () => ({ LeftColumnFooter: () => <div data-testid="stub-footer" /> }));
vi.mock('../LeftNav', () => ({
  LeftNav: ({ selectedProject, onOpenProjectDeck }: { selectedProject: string | null; onOpenProjectDeck: () => void }) => (
    <nav data-testid="stub-nav">
      <button
        data-testid="left-nav-files"
        onClick={() => {
          if (selectedProject) useWorkDockStore.getState().openDock(selectedProject, { tab: 'files' });
          onOpenProjectDeck();
        }}
      >
        Files
      </button>
    </nav>
  ),
}));
vi.mock('../NewConversationButton', () => ({ NewConversationButton: () => <button data-testid="stub-new-conversation">New conversation</button> }));
vi.mock('../deck/DeckDataHost', () => ({ DeckDataHost: () => null }));
vi.mock('../../CommandDeck/ForkModal', () => ({
  ForkModal: ({ conversation }: { conversation: { name: string } }) => <div data-testid="fork-modal">{conversation.name}</div>,
}));
vi.mock('../deck/useOpenConversation', () => ({ useOpenConversation: () => vi.fn() }));

let narrow = false;
function stubMatchMedia() {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: narrow,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
}

function Shell({ selectedProject, calls }: { selectedProject: string | null; calls?: DeckNavigationCall[] }) {
  useEffect(() => installShortcutListener(), []);
  return (
    <TestDeckNavigationProvider calls={calls}>
      <LeftColumn
        activeTab="flywheel"
        selectedProject={selectedProject}
        onTabChange={vi.fn()}
        onNewProject={vi.fn()}
        onNewWorkspace={vi.fn()}
        onOpenUpdater={vi.fn()}
        onSelectWorkspace={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />
    </TestDeckNavigationProvider>
  );
}

function renderShell(selectedProject: string | null = 'alpha', calls?: DeckNavigationCall[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], []);
  client.setQueryData(['conversations'], []);
  client.setQueryData(['registered-projects'], []);
  return render(
    <QueryClientProvider client={client}>
      <Shell selectedProject={selectedProject} calls={calls} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  narrow = false;
  stubMatchMedia();
  resetShortcutsForTests();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useWorkDockStore.setState({ byDeck: {} });
});

describe('LeftColumn (PAN-5293 F-D18)', () => {
  it('starts 264 px wide and its drag handle clamps to 640 and persists', () => {
    renderShell();
    const column = screen.getByTestId('left-column');
    expect(column.style.width).toBe('264px');

    fireEvent.mouseDown(screen.getByTestId('left-column-resize'), { clientX: 264 });
    fireEvent.mouseMove(window, { clientX: 500 });
    fireEvent.mouseUp(window);
    expect(column.style.width).toBe('500px');

    fireEvent.mouseDown(screen.getByTestId('left-column-resize'), { clientX: 500 });
    fireEvent.mouseMove(window, { clientX: 900 });
    fireEvent.mouseUp(window);
    expect(column.style.width).toBe('640px');
    expect(localStorage.getItem(LEFT_COLUMN_WIDTH_KEY)).toBe('640');

    fireEvent.mouseDown(screen.getByTestId('left-column-resize'), { clientX: 640 });
    fireEvent.mouseMove(window, { clientX: 100 });
    fireEvent.mouseUp(window);
    expect(column.style.width).toBe('240px');
  });

  it('[ collapses it to 48 px, hides the lists and persists', () => {
    renderShell();
    expect(screen.getByTestId('stub-conversations')).toBeInTheDocument();
    act(() => {
      fireEvent.keyDown(document.body, { key: '[' });
    });
    expect(screen.getByTestId('left-column').style.width).toBe('48px');
    expect(screen.queryByTestId('stub-conversations')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-issues')).not.toBeInTheDocument();
    expect(localStorage.getItem(LEFT_COLUMN_COLLAPSED_KEY)).toBe('true');
  });

  it('with no project shows "Choose a project", the hint and no list sections', () => {
    renderShell(null);
    expect(screen.getByTestId('project-switcher')).toHaveTextContent('Choose a project');
    expect(screen.getByText('Pick a project to see its conversations and issues')).toBeInTheDocument();
    expect(screen.getByTestId('stub-new-conversation')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-conversations')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-issues')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-workspaces')).not.toBeInTheDocument();
  });

  it('in the All projects deck shows Conversations but no Issues or Workspaces (PAN-5343 H-D4)', () => {
    renderShell('__all-projects__');
    expect(screen.getByTestId('stub-conversations')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-issues')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-workspaces')).not.toBeInTheDocument();
  });

  it('below 900 px is a drawer hidden until the open-navigation event, closed by its overlay', () => {
    narrow = true;
    stubMatchMedia();
    renderShell();
    // jsdom loads no Tailwind CSS, so assert the display class; the
    // Playwright checklist covers the real browser at 800 px.
    expect(screen.getByTestId('left-column')).toHaveClass('hidden');

    // The app bar's Open navigation button (AppChrome) sends this event.
    act(() => {
      window.dispatchEvent(new Event(OPEN_LEFT_COLUMN_EVENT));
    });
    expect(screen.getByTestId('left-column')).not.toHaveClass('hidden');
    expect(screen.getByTestId('left-column')).toHaveClass('fixed');

    fireEvent.click(screen.getByTestId('left-column-overlay'));
    expect(screen.getByTestId('left-column')).toHaveClass('hidden');
  });

  it('the Files item opens the selected deck through openInDeck (PAN-5448)', () => {
    const calls: DeckNavigationCall[] = [];
    renderShell('alpha', calls);
    fireEvent.click(screen.getByTestId('left-nav-files'));
    expect(calls).toContainEqual({ method: 'openInDeck', target: { projectKey: 'alpha' } });
    expect(useWorkDockStore.getState().byDeck.alpha).toMatchObject({ open: true, tab: 'files' });
  });
});

describe('DeckDialogsHost (PAN-5293 §6.1)', () => {
  it('opens the fork modal for an overdeck:open-fork-modal event', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DeckDialogsHost selectedProject="alpha" />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId('fork-modal')).not.toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new CustomEvent('overdeck:open-fork-modal', { detail: { conversation: { id: 1, name: 'conv-a' }, mode: 'handoff' } }));
    });
    expect(screen.getByTestId('fork-modal')).toHaveTextContent('conv-a');
  });

  it('renders the plan-usage widget directly above the footer (PAN-6054)', () => {
    useDashboardStore.setState({ planUsage: mixedSnapshot() });
    try {
      renderShell();
      const widget = screen.getByTestId('plan-usage-widget');
      expect(widget.nextElementSibling).toBe(screen.getByTestId('stub-footer'));
    } finally {
      useDashboardStore.setState({ planUsage: null });
    }
  });
});
