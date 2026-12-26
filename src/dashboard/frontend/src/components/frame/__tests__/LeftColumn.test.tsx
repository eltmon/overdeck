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
import { LEFT_COLUMN_LISTS_SPLIT_KEY, LEFT_COLUMN_TOP_HEIGHT_KEY } from '../columnDividers';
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

/**
 * happy-dom reports zero for every rect, so stub it by testid: the content
 * div always reports the natural height, and the scroller reports the
 * smaller of natural and its own `max-height` style, mirroring the real
 * CSS clamp (PAN-6600 Decision 1).
 */
function stubColumnRects(natural = 275) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const testId = this.getAttribute('data-testid');
    let height = 0;
    if (testId === 'left-column-top-content') height = natural;
    else if (testId === 'left-column-top') {
      const maxHeight = parseFloat(this.style.maxHeight) || natural;
      height = Math.min(natural, maxHeight);
    } else if (testId === 'left-column-lists') height = 500;
    else if (testId === 'left-column-conversations') {
      height = 5 * (parseFloat(this.style.flexBasis) || 60);
    }
    return { top: 0, bottom: height, left: 0, right: 0, width: 0, height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
}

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
    expect(screen.queryByTestId('left-column-split-divider')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-conversations')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-issues')).not.toBeInTheDocument();
    expect(localStorage.getItem(LEFT_COLUMN_COLLAPSED_KEY)).toBe('true');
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
    expect(screen.getByTestId('left-column-top-divider')).toBeInTheDocument();
    expect(screen.getByTestId('left-column-conversations').style.flex).toMatch(/^1 1 0(px)?$/);
    expect(screen.getByTestId('stub-conversations')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-issues')).not.toBeInTheDocument();
    // Its own block above the lists, so the conversation pane keeps its size.
    const block = screen.getByTestId('left-column-workspaces');
    expect(block).toContainElement(screen.getByTestId('stub-workspaces'));
    expect(block.compareDocumentPosition(screen.getByTestId('left-column-lists')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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

  it('the Files item opens the selected deck through openInDeck (PAN-5448)', () => {
    const calls: DeckNavigationCall[] = [];
    renderShell('alpha', calls);
    fireEvent.click(screen.getByTestId('left-nav-files'));
    expect(calls).toContainEqual({ method: 'openInDeck', target: { projectKey: 'alpha' } });
    expect(useWorkDockStore.getState().byDeck.alpha).toMatchObject({ open: true, tab: 'files' });
  });
});

describe('top divider (PAN-6600 WI-1)', () => {
  it('drags up to shrink and persist, floors at 40, and dragging past natural height removes the key (AC1)', () => {
    renderShell();
    stubColumnRects();
    const divider = screen.getByTestId('left-column-top-divider');
    const top = screen.getByTestId('left-column-top');

    fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
    fireEvent.pointerMove(divider, { clientY: 200, pointerId: 1 });
    fireEvent.pointerUp(divider, { clientY: 200, pointerId: 1 });
    expect(top.style.maxHeight).toBe('175px');
    expect(localStorage.getItem(LEFT_COLUMN_TOP_HEIGHT_KEY)).toBe('175');

    // Drag beyond the top of the whole block.
    fireEvent.pointerDown(divider, { button: 0, clientY: 200, pointerId: 1 });
    fireEvent.pointerMove(divider, { clientY: 0, pointerId: 1 });
    fireEvent.pointerUp(divider, { clientY: 0, pointerId: 1 });
    expect(top.style.maxHeight).toBe('64px');
    expect(localStorage.getItem(LEFT_COLUMN_TOP_HEIGHT_KEY)).toBe('64');

    // From 40, drag down past the 275 natural height: the key is removed.
    fireEvent.pointerDown(divider, { button: 0, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(divider, { clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(divider, { clientY: 400, pointerId: 1 });
    expect(top.style.maxHeight).toBe('');
    expect(localStorage.getItem(LEFT_COLUMN_TOP_HEIGHT_KEY)).toBeNull();
  });

  it('does not persist when the pointer never moved', () => {
    renderShell();
    stubColumnRects();
    const divider = screen.getByTestId('left-column-top-divider');
    fireEvent.pointerDown(divider, { button: 0, clientY: 200, pointerId: 1 });
    fireEvent.pointerUp(divider, { clientY: 200, pointerId: 1 });
    expect(localStorage.getItem(LEFT_COLUMN_TOP_HEIGHT_KEY)).toBeNull();
  });

  it('restores a saved 120 on mount; garbage and 9999 leave the divider present at natural height (AC2)', () => {
    localStorage.setItem(LEFT_COLUMN_TOP_HEIGHT_KEY, '120');
    renderShell();
    expect(screen.getByTestId('left-column-top').style.maxHeight).toBe('120px');
    expect(screen.getByTestId('left-column-top-divider')).toBeInTheDocument();
    cleanup();

    localStorage.setItem(LEFT_COLUMN_TOP_HEIGHT_KEY, 'garbage');
    renderShell();
    expect(screen.getByTestId('left-column-top').style.maxHeight).toBe('');
    expect(screen.getByTestId('left-column-top-divider')).toBeInTheDocument();
    cleanup();

    localStorage.setItem(LEFT_COLUMN_TOP_HEIGHT_KEY, '9999');
    renderShell();
    stubColumnRects();
    expect(screen.getByTestId('left-column-top-divider')).toBeInTheDocument();
    expect(screen.getByTestId('left-column-top').getBoundingClientRect().height).toBe(275);
  });

  it('double-click removes the key and restores natural height; arrow keys step 16px from rendered height and persist (AC3)', () => {
    localStorage.setItem(LEFT_COLUMN_TOP_HEIGHT_KEY, '150');
    renderShell();
    const divider = screen.getByTestId('left-column-top-divider');
    const top = screen.getByTestId('left-column-top');
    fireEvent.doubleClick(divider);
    expect(top.style.maxHeight).toBe('');
    expect(localStorage.getItem(LEFT_COLUMN_TOP_HEIGHT_KEY)).toBeNull();
    cleanup();

    localStorage.setItem(LEFT_COLUMN_TOP_HEIGHT_KEY, '100');
    renderShell();
    stubColumnRects();
    const divider2 = screen.getByTestId('left-column-top-divider');
    const top2 = screen.getByTestId('left-column-top');
    fireEvent.keyDown(divider2, { key: 'ArrowDown' });
    expect(top2.style.maxHeight).toBe('116px');
    expect(localStorage.getItem(LEFT_COLUMN_TOP_HEIGHT_KEY)).toBe('116');
    fireEvent.keyDown(divider2, { key: 'ArrowUp' });
    expect(top2.style.maxHeight).toBe('100px');
    expect(localStorage.getItem(LEFT_COLUMN_TOP_HEIGHT_KEY)).toBe('100');
  });

  it('renders no top divider and ignores a saved height when collapsed, in the drawer, or with no project (AC4)', () => {
    localStorage.setItem(LEFT_COLUMN_TOP_HEIGHT_KEY, '120');
    renderShell();
    act(() => { fireEvent.keyDown(document.body, { key: '[' }); });
    expect(screen.queryByTestId('left-column-top-divider')).not.toBeInTheDocument();
    expect(screen.queryByTestId('left-column-top')).not.toBeInTheDocument();
    cleanup();
    localStorage.clear();

    localStorage.setItem(LEFT_COLUMN_TOP_HEIGHT_KEY, '120');
    narrow = true;
    stubMatchMedia();
    renderShell();
    expect(screen.queryByTestId('left-column-top-divider')).not.toBeInTheDocument();
    expect(screen.getByTestId('left-column-top').style.maxHeight).toBe('');
    narrow = false;
    cleanup();

    localStorage.setItem(LEFT_COLUMN_TOP_HEIGHT_KEY, '120');
    renderShell(null);
    expect(screen.queryByTestId('left-column-top-divider')).not.toBeInTheDocument();
    expect(screen.getByTestId('left-column-top').style.maxHeight).toBe('');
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

  it('restores the saved height, steps with the arrow keys, and gives way before the lists and navigation', () => {
    localStorage.setItem(LEFT_COLUMN_WORKSPACES_HEIGHT_KEY, '200');
    renderShell('alpha', undefined, [SPANNING]);
    stubBlockRect();
    const block = screen.getByTestId('left-column-workspaces');
    expect(block.style.flexBasis).toBe('200px');
    fireEvent.keyDown(screen.getByTestId('left-column-workspaces-divider'), { key: 'ArrowDown' });
    expect(localStorage.getItem(LEFT_COLUMN_WORKSPACES_HEIGHT_KEY)).toBe('216');
    const shrink = (id: string) => Number(screen.getByTestId(id).style.flexShrink);
    expect(shrink('left-column-workspaces')).toBeGreaterThan(shrink('left-column-lists') * 100);
    expect(shrink('left-column-lists')).toBeGreaterThan(shrink('left-column-top') * 100);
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
