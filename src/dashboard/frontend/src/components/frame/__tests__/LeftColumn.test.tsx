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
import { reloadLeftLists, revealLeftList, setIssueFilters, useLeftLists } from '../../../lib/leftLists';
import { DeckDialogsHost } from '../deck/DeckDialogsHost';
import { TestDeckNavigationProvider, type DeckNavigationCall } from '../deck/deckNavigation';
import { installShortcutListener, resetShortcutsForTests } from '../../../lib/shortcuts/registry';
import { useWorkDockStore } from '../../dock/workDockStore';
import { useDashboardStore } from '../../../lib/store';
import { mixedSnapshot } from '../../plan-usage/__tests__/fixtures';

vi.mock('../ConversationsSection', () => ({ ConversationsSection: () => <div data-testid="stub-conversations" /> }));
vi.mock('../IssuesSection', () => ({ IssuesSection: () => <div data-testid="stub-issues" /> }));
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

function renderShell(selectedProject: string | null = 'alpha', calls?: DeckNavigationCall[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], []);
  client.setQueryData(['conversations'], []);
  client.setQueryData(['registered-projects'], [{ key: 'alpha', name: 'alpha', path: '/alpha' }]);
  client.setQueryData(['conv-ask-user-question'], []);
  client.setQueryData(['agent-requests'], []);
  return render(
    <QueryClientProvider client={client}>
      <Shell selectedProject={selectedProject} calls={calls} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  reloadLeftLists();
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
    else if (testId === 'left-list-conversations') {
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

  it('the arrow keys on the handle save a step from the rendered width (PAN-8431)', () => {
    localStorage.setItem(LEFT_COLUMN_WIDTH_KEY, '480');
    renderShell();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const width = this.getAttribute('data-testid') === 'left-column-lists' ? 300 : 0;
      return { top: 0, bottom: 0, left: 0, right: 0, width, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const handle = screen.getByRole('separator', { name: 'Resize lists' });
    expect(handle.tabIndex).toBe(0);
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(screen.getByTestId('left-column-lists').style.width).toBe('316px');
    expect(localStorage.getItem(LEFT_COLUMN_WIDTH_KEY)).toBe('316');
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(localStorage.getItem(LEFT_COLUMN_WIDTH_KEY)).toBe('200');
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

  it('with no project shows "Choose a project", New and both lists, whose tabs have no counts (PAN-6979, PAN-7480 D-8)', () => {
    renderShell(null);
    expect(screen.getByTestId('project-switcher')).toHaveTextContent('Choose a project');
    expect(screen.getByTestId('stub-new-conversation')).toBeInTheDocument();
    expect(screen.getByTestId('stub-conversations')).toBeInTheDocument();
    expect(screen.getByTestId('stub-issues')).toBeInTheDocument();
    expect(screen.queryByTestId('left-list-count-conversations')).not.toBeInTheDocument();
    expect(screen.queryByTestId('left-list-count-issues')).not.toBeInTheDocument();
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

describe('two lists as tabs (PAN-7480 D-4)', () => {
  const pane = (list: string) => screen.getByTestId(`left-list-${list}`);

  it('keeps the other list mounted, inert and laid out behind the chosen one, and a tab switch mounts nothing', () => {
    renderShell();
    const rows = [screen.getByTestId('stub-conversations'), screen.getByTestId('stub-issues')];
    expect(pane('conversations')).not.toHaveAttribute('inert');
    expect(pane('issues')).toHaveAttribute('inert');
    expect(pane('issues').className).toContain('behind');

    fireEvent.click(screen.getByRole('tab', { name: 'Issues' }));
    expect(pane('conversations')).toHaveAttribute('inert');
    expect(pane('issues')).not.toHaveAttribute('inert');
    expect([screen.getByTestId('stub-conversations'), screen.getByTestId('stub-issues')]).toEqual(rows);
    expect(screen.getByRole('tabpanel', { name: 'Issues' })).toBe(pane('issues'));
  });

  it('remembers the tab per project, also after a reload', () => {
    const view = renderShell('alpha');
    fireEvent.click(screen.getByRole('tab', { name: 'Issues' }));
    view.unmount();
    renderShell('beta');
    expect(screen.getByRole('tab', { selected: true })).toHaveAccessibleName(/^Conversations/);
    cleanup();
    reloadLeftLists();
    renderShell('alpha');
    expect(screen.getByRole('tab', { selected: true })).toHaveAccessibleName(/^Issues/);
  });

  it('opens the tab of a link without a project in the first project that is selected', () => {
    useLeftLists.setState({ projects: {} });
    setIssueFilters('alpha', { filter: 'open' });
    revealLeftList('alpha', 'issues');
    act(() => revealLeftList(null, 'conversations'));
    renderShell(null);
    expect(useLeftLists.getState().pendingReveal).toBe('conversations');
    cleanup();
    renderShell('alpha');
    expect(screen.getByRole('tab', { selected: true })).toHaveAccessibleName(/^Conversations/);
    expect(useLeftLists.getState().pendingReveal).toBeNull();
  });
});

describe('both lists at once (PAN-7480 FR-4)', () => {
  function renderBoth() {
    const view = renderShell();
    fireEvent.click(screen.getByRole('button', { name: 'Show both lists' }));
    return view;
  }
  const pane = (list: string) => screen.getByTestId(`left-list-${list}`);

  it('shows two headings in place of the tabs, remembers it, and the same button goes back', () => {
    const view = renderBoth();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument();
    for (const list of ['conversations', 'issues']) {
      expect(pane(list)).not.toHaveAttribute('inert');
      expect(screen.getByTestId(`left-list-heading-${list}`)).toHaveAttribute('aria-expanded', 'true');
    }
    view.unmount();
    reloadLeftLists();
    renderShell();
    const back = screen.getByRole('button', { name: 'Back to tabs' });
    expect(back).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(back);
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show both lists' })).toBe(back);
  });

  it('folds each part to its heading, keeps its rows mounted, and has a line only between two open parts', () => {
    renderBoth();
    expect(screen.getByTestId('left-column-split-divider')).toBeInTheDocument();
    const rows = screen.getByTestId('stub-conversations');
    fireEvent.click(screen.getByTestId('left-list-heading-conversations'));
    expect(screen.getByTestId('left-list-heading-conversations')).toHaveAttribute('aria-expanded', 'false');
    expect(pane('conversations').className).toContain('folded');
    expect(screen.getByTestId('stub-conversations')).toBe(rows);
    expect(rows.closest('[inert]')).not.toBeNull();
    expect(screen.queryByTestId('left-column-split-divider')).not.toBeInTheDocument();
    act(() => revealLeftList('alpha', 'conversations'));
    expect(screen.getByTestId('left-list-heading-conversations')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('left-column-split-divider')).toBeInTheDocument();
  });

  it.each([['40', '40%'], ['5', '15%'], ['99', '85%']])('restores the split %s as %s', (saved, expected) => {
    localStorage.setItem(LEFT_COLUMN_LISTS_SPLIT_KEY, saved);
    renderBoth();
    expect(pane('conversations').style.flexBasis).toBe(expected);
  });

  it('previews from the rendered split and persists on release, even beyond the pane edges', () => {
    renderBoth();
    stubColumnRects();
    const divider = screen.getByRole('separator', { name: 'Resize conversation list' });
    for (const [delta, expected] of [[-100, 40], [-600, 15], [600, 85]] as const) {
      const saved = localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY);
      fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
      fireEvent.pointerMove(divider, { clientY: 300 + delta, pointerId: 1 });
      expect(pane('conversations').style.flexBasis).toBe(expected + '%');
      expect(localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY)).toBe(saved);
      fireEvent.pointerUp(divider, { pointerId: 1 });
      expect(localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY)).toBe(String(expected));
    }
  });

  it('steps by five points, persists each step and goes back to halves on a double click', () => {
    renderBoth();
    stubColumnRects();
    const divider = screen.getByTestId('left-column-split-divider');
    fireEvent.keyDown(divider, { key: 'ArrowUp' });
    expect(pane('conversations').style.flexBasis).toBe('55%');
    // PAN-6977: a saved split may shrink, so it never pushes the lower part out of the column.
    expect(pane('conversations').style.flexShrink).toBe('1');
    expect(localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY)).toBe('55');
    fireEvent.keyDown(divider, { key: 'ArrowDown' });
    expect(pane('conversations').style.flexBasis).toBe('60%');
    expect(localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY)).toBe('60');
    fireEvent.doubleClick(divider);
    expect(pane('conversations').style.flex).toBe('');
    expect(localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY)).toBeNull();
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
