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
import { LEFT_COLUMN_LISTS_SPLIT_KEY } from '../columnDividers';
import { LEFT_MENU_OPEN_KEY } from '../sidePanelFit';
import { LEFT_COLUMN_WORKSPACES_HEIGHT_KEY } from '../WorkspacesBlock';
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
vi.mock('../NewConversationButton', () => ({
  NewConversationButton: () => <button data-testid="stub-new-conversation">New conversation</button>,
  NewConversationTarget: () => null,
}));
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

function Shell({ selectedProject, calls, epicKey, workspaceId }: { selectedProject: string | null; calls?: DeckNavigationCall[]; epicKey?: string; workspaceId?: string }) {
  useEffect(() => installShortcutListener(), []);
  return (
    <TestDeckNavigationProvider calls={calls}>
      <LeftColumn
        activeTab="flywheel"
        selectedProject={selectedProject}
        selectedEpicKey={epicKey}
        selectedWorkspaceId={workspaceId}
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

/** A ticket that spans two projects, so the Workspaces block has a row in every mode. */
const SPANNING = {
  id: 'ws-1', projectId: 'alpha', kind: 'issue', origin: 'pipeline', name: 'feature-pan-1', issueId: 'PAN-1',
  isFavorite: false, isArchived: false, title: null, lastAccessedAt: 1, memberProjects: ['alpha', 'beta'],
};

function renderShell(selectedProject: string | null = 'alpha', calls?: DeckNavigationCall[], workspaces: unknown[] = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], []);
  client.setQueryData(['conversations'], []);
  client.setQueryData(['registered-projects'], [{ key: 'alpha', name: 'alpha', path: '/alpha' }]);
  client.setQueryData(['workspace-registry'], workspaces);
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
  vi.restoreAllMocks();
  useWorkDockStore.setState({ byDeck: {} });
});

/** happy-dom reports zero for every rect, so give the two panes heights by test id. */
function stubColumnRects() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const testId = this.getAttribute('data-testid');
    let height = 0;
    if (testId === 'left-column-panes') height = 500;
    else if (testId === 'left-column-conversations') {
      height = 5 * (parseFloat(this.style.flexBasis) || 60);
    }
    return { top: 0, bottom: height, left: 0, right: 0, width: 0, height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
}

describe('LeftColumn (PAN-5293 F-D18)', () => {
  it('starts with a 52 px menu and a 350 px list column; the drag handle clamps to 200-480 and persists (PAN-7480 D-2)', () => {
    renderShell();
    const lists = screen.getByTestId('left-column-lists');
    expect(screen.getByTestId('left-menu').style.width).toBe('52px');
    expect(lists.style.width).toBe('350px');
    // The page beside it keeps 480 px, whatever the two parts ask for.
    expect(screen.getByTestId('left-column').style.maxWidth).toBe('calc(100vw - 480px)');

    const drag = (from: number, to: number) => {
      fireEvent.mouseDown(screen.getByTestId('left-column-resize'), { clientX: from });
      fireEvent.mouseMove(window, { clientX: to });
      fireEvent.mouseUp(window);
    };
    drag(350, 400);
    expect(lists.style.width).toBe('400px');
    drag(400, 900);
    expect(lists.style.width).toBe('480px');
    expect(localStorage.getItem(LEFT_COLUMN_WIDTH_KEY)).toBe('480');
    drag(480, 10);
    expect(lists.style.width).toBe('200px');
  });

  it('a drag starts from the rendered width of the list column, not of the whole left side (PAN-7480 D-2)', () => {
    localStorage.setItem(LEFT_COLUMN_WIDTH_KEY, '480');
    renderShell();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const width = { 'left-column-lists': 300, 'left-column': 504 }[this.getAttribute('data-testid') ?? ''] ?? 0;
      return { top: 0, bottom: 0, left: 0, right: 0, width, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    fireEvent.mouseDown(screen.getByTestId('left-column-resize'), { clientX: 300 });
    fireEvent.mouseMove(window, { clientX: 310 });
    fireEvent.mouseUp(window);
    expect(screen.getByTestId('left-column-lists').style.width).toBe('310px');
  });

  it('[ folds the list column away and persists; the menu stays, with the project mark and New (PAN-7480 D-3)', () => {
    renderShell();
    const menu = screen.getByTestId('left-menu');
    expect(screen.getByTestId('stub-conversations')).toBeInTheDocument();
    expect(menu).not.toContainElement(screen.getByTestId('project-switcher'));
    act(() => {
      fireEvent.keyDown(document.body, { key: '[' });
    });
    expect(screen.queryByTestId('left-column-lists')).not.toBeInTheDocument();
    expect(screen.queryByTestId('left-column-split-divider')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-conversations')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-issues')).not.toBeInTheDocument();
    expect(localStorage.getItem(LEFT_COLUMN_COLLAPSED_KEY)).toBe('true');

    expect(screen.getByTestId('left-menu')).toBe(menu);
    expect(menu.style.width).toBe('52px');
    expect(menu).toContainElement(screen.getByTestId('project-switcher'));
    expect(screen.getByTestId('project-switcher')).toHaveAccessibleName('alpha');
    expect(screen.getAllByTestId('stub-new-conversation')).toHaveLength(1);
    expect(menu).toContainElement(screen.getByTestId('stub-new-conversation'));

    act(() => {
      fireEvent.keyDown(document.body, { key: '[' });
    });
    expect(screen.getByTestId('left-column-lists')).toContainElement(screen.getByTestId('project-switcher'));
  });

  it('with no project shows "Choose a project", the hint, the Workspaces section and no other list sections (PAN-6979)', () => {
    renderShell(null, undefined, [SPANNING]);
    expect(screen.queryByTestId('left-column-split-divider')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher')).toHaveTextContent('Choose a project');
    expect(screen.getByText('Pick a project to see its conversations and issues')).toBeInTheDocument();
    expect(screen.getByTestId('stub-new-conversation')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-conversations')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-issues')).not.toBeInTheDocument();
    expect(screen.getByTestId('stub-workspaces')).toBeInTheDocument();
  });

  it('in the All projects deck shows Workspaces above Conversations but no Issues (PAN-5343 H-D4, PAN-6979)', () => {
    localStorage.setItem(LEFT_COLUMN_LISTS_SPLIT_KEY, '40');
    renderShell('__all-projects__', undefined, [SPANNING]);
    expect(screen.queryByTestId('left-column-split-divider')).not.toBeInTheDocument();
    expect(screen.getByTestId('left-column-conversations').style.flex).toMatch(/^1 1 0(px)?$/);
    expect(screen.getByTestId('stub-conversations')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-issues')).not.toBeInTheDocument();
    // Its own block above the lists, so the conversation pane keeps its size.
    const block = screen.getByTestId('left-column-workspaces');
    expect(block).toContainElement(screen.getByTestId('stub-workspaces'));
    expect(block.compareDocumentPosition(screen.getByTestId('left-column-panes')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('below 900 px is a drawer hidden until the open-navigation event, closed by its overlay', () => {
    localStorage.setItem(LEFT_COLUMN_LISTS_SPLIT_KEY, '40');
    narrow = true;
    stubMatchMedia();
    renderShell();
    expect(screen.queryByTestId('left-column-split-divider')).not.toBeInTheDocument();
    expect(screen.getByTestId('left-column-conversations').style.maxHeight).toBe('60%');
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

  it('closes the drawer when the epic or the workspace on screen changes (PAN-7139)', () => {
    narrow = true;
    stubMatchMedia();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const shell = (page: { epicKey?: string; workspaceId?: string }) => <QueryClientProvider client={client}><Shell selectedProject="alpha" {...page} /></QueryClientProvider>;
    const { rerender } = render(shell({ epicKey: 'A-1' }));
    const open = () => act(() => { window.dispatchEvent(new Event(OPEN_LEFT_COLUMN_EVENT)); });
    for (const page of [{ epicKey: 'B-1' }, { workspaceId: 'ws-1' }, { workspaceId: 'ws-2' }]) {
      open();
      expect(screen.getByTestId('left-column')).not.toHaveClass('hidden');
      rerender(shell(page));
      expect(screen.getByTestId('left-column')).toHaveClass('hidden');
    }
  });

  it('takes the focus on open and returns it to the opener on Escape (PAN-7073)', () => {
    // happy-dom has no checkVisibility; this drawer hides with a class instead of unmounting.
    (HTMLElement.prototype as { checkVisibility?: () => boolean }).checkVisibility = function (this: HTMLElement) {
      return !this.classList.contains('hidden');
    };
    try {
      narrow = true;
      stubMatchMedia();
      renderShell();
      const opener = document.createElement('button');
      document.body.appendChild(opener);
      opener.focus();
      act(() => { window.dispatchEvent(new Event(OPEN_LEFT_COLUMN_EVENT)); });
      expect(document.activeElement).toBe(screen.getByTestId('left-column'));
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.getByTestId('left-column')).toHaveClass('hidden');
      expect(document.activeElement).toBe(opener);
      opener.remove();
    } finally {
      delete (HTMLElement.prototype as { checkVisibility?: () => boolean }).checkVisibility;
    }
  });

  it('at 900 px or wider has no tabindex, and Escape leaves it and the focus unchanged (PAN-7073)', () => {
    renderShell();
    expect(screen.getByTestId('left-column')).not.toHaveAttribute('tabindex');
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('left-column')).not.toHaveClass('hidden');
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('below 900 px the names lie over the list, are not remembered, and close on Escape before the drawer does (PAN-7480 D-12)', () => {
    localStorage.setItem(LEFT_MENU_OPEN_KEY, 'true');
    narrow = true;
    stubMatchMedia();
    renderShell();
    const open = () => act(() => { window.dispatchEvent(new Event(OPEN_LEFT_COLUMN_EVENT)); });
    open();
    const menu = screen.getByTestId('left-menu');
    expect(menu.style.width).toBe('52px');
    fireEvent.click(screen.getByRole('button', { name: 'Show names' }));
    expect(menu.style.width).toBe('204px');
    // The menu's place in the row does not grow, so the list is covered, not pushed.
    expect(menu.parentElement!.style.width).toBe('52px');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(menu.style.width).toBe('52px');
    expect(screen.getByTestId('left-column')).not.toHaveClass('hidden');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('left-column')).toHaveClass('hidden');
    expect(localStorage.getItem(LEFT_MENU_OPEN_KEY)).toBe('true');

    open();
    fireEvent.click(screen.getByRole('button', { name: 'Show names' }));
    fireEvent.click(screen.getByTestId('left-nav-files'));
    expect(menu.style.width).toBe('52px');
  });

  it('the Files item opens the selected deck through openInDeck (PAN-5448)', () => {
    const calls: DeckNavigationCall[] = [];
    renderShell('alpha', calls);
    fireEvent.click(screen.getByTestId('left-nav-files'));
    expect(calls).toContainEqual({ method: 'openInDeck', target: { projectKey: 'alpha' } });
    expect(useWorkDockStore.getState().byDeck.alpha).toMatchObject({ open: true, tab: 'files' });
  });
});

describe('conversation list divider (PAN-6600)', () => {
  it.each([['40', '40%'], ['5', '15%'], ['99', '85%']])('restores %s as %s', (saved, expected) => {
    localStorage.setItem(LEFT_COLUMN_LISTS_SPLIT_KEY, saved);
    renderShell();
    expect(screen.getByTestId('left-column-conversations').style.flexBasis).toBe(expected);
  });

  it('previews from the rendered split and persists on release, even beyond the pane edges', () => {
    renderShell();
    stubColumnRects();
    const divider = screen.getByRole('separator', { name: 'Resize conversation list' });
    const pane = screen.getByTestId('left-column-conversations');
    for (const [delta, expected] of [[-100, 40], [-600, 15], [600, 85]] as const) {
      const saved = localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY);
      fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
      fireEvent.pointerMove(divider, { clientY: 300 + delta, pointerId: 1 });
      expect(pane.style.flexBasis).toBe(expected + '%');
      expect(localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY)).toBe(saved);
      fireEvent.pointerUp(divider, { pointerId: 1 });
      expect(localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY)).toBe(String(expected));
    }
  });

  it('steps by five points, persists each step and restores automatic sizing on double-click', () => {
    renderShell();
    stubColumnRects();
    const divider = screen.getByTestId('left-column-split-divider');
    const pane = screen.getByTestId('left-column-conversations');
    fireEvent.keyDown(divider, { key: 'ArrowUp' });
    expect(pane.style.flexBasis).toBe('55%');
    // PAN-6977: a saved split may shrink, so it never pushes the lower pane out of the column.
    expect(pane.style.flexShrink).toBe('1');
    expect(screen.getByTestId('left-column-lower')).toHaveClass('has-[[data-membership-alert]]:min-h-[min(190px,65%)]');
    expect(localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY)).toBe('55');
    fireEvent.keyDown(divider, { key: 'ArrowDown' });
    expect(pane.style.flexBasis).toBe('60%');
    expect(localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY)).toBe('60');
    fireEvent.doubleClick(divider);
    expect(pane.style.flexBasis).toBe('auto');
    expect(pane.style.maxHeight).toBe('60%');
    expect(localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY)).toBeNull();
  });
});

describe('Workspaces divider (PAN-7144)', () => {
  function stubBlockRect() {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const wanted = this.getAttribute('data-testid') === 'left-column-workspaces' ? parseFloat(this.style.flexBasis) || 180 : 0;
      const height = Math.min(wanted, 300); // the column has room for 300 px
      return { top: 0, bottom: height, left: 0, right: 0, width: 0, height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
  }

  it.each(['alpha', '__all-projects__', null])('shows the block and its line only when it has rows (project %s)', (project) => {
    const { unmount } = renderShell(project, undefined, [{ ...SPANNING, memberProjects: undefined }]);
    expect(screen.queryByTestId('left-column-workspaces')).toBeNull();
    expect(screen.queryByTestId('left-column-workspaces-divider')).toBeNull();
    unmount();
    renderShell(project, undefined, [SPANNING]);
    expect(screen.getByTestId('left-column-workspaces').style.maxHeight).toBe('25%');
    expect(screen.getByRole('separator', { name: 'Resize workspaces' })).toBeInTheDocument();
  });

  it('drags past the default quarter, saves the height the column had room for, and resets on double-click', () => {
    renderShell('alpha', undefined, [SPANNING]);
    stubBlockRect();
    const block = screen.getByTestId('left-column-workspaces');
    const divider = screen.getByTestId('left-column-workspaces-divider');
    for (const [delta, saved] of [[50, '230'], [-900, '96'], [900, '300']] as const) {
      fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
      fireEvent.pointerMove(divider, { clientY: 300 + delta, pointerId: 1 });
      expect(block.style.maxHeight).toBe('');
      fireEvent.pointerUp(divider, { pointerId: 1 });
      expect(localStorage.getItem(LEFT_COLUMN_WORKSPACES_HEIGHT_KEY)).toBe(saved);
      expect(block.style.flexBasis).toBe(`${saved}px`);
    }
    fireEvent.doubleClick(divider);
    expect(localStorage.getItem(LEFT_COLUMN_WORKSPACES_HEIGHT_KEY)).toBeNull();
    expect(block.style.maxHeight).toBe('25%');
  });

  it('restores the saved height, steps with the arrow keys, and gives way before the lists', () => {
    localStorage.setItem(LEFT_COLUMN_WORKSPACES_HEIGHT_KEY, '200');
    renderShell('alpha', undefined, [SPANNING]);
    stubBlockRect();
    const block = screen.getByTestId('left-column-workspaces');
    expect(block.style.flexBasis).toBe('200px');
    fireEvent.keyDown(screen.getByTestId('left-column-workspaces-divider'), { key: 'ArrowDown' });
    expect(localStorage.getItem(LEFT_COLUMN_WORKSPACES_HEIGHT_KEY)).toBe('216');
    const shrink = (id: string) => Number(screen.getByTestId(id).style.flexShrink);
    expect(shrink('left-column-workspaces')).toBeGreaterThan(shrink('left-column-panes') * 100);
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
      expect(screen.getByTestId('plan-usage-widget-rail').nextElementSibling).toBe(screen.getByTestId('stub-footer'));
      fireEvent.click(screen.getByRole('button', { name: 'Show names' }));
      expect(screen.getByTestId('plan-usage-widget').nextElementSibling).toBe(screen.getByTestId('stub-footer'));
    } finally {
      useDashboardStore.setState({ planUsage: null });
    }
  });
});
