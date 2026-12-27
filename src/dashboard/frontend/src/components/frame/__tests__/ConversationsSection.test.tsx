/**
 * PAN-5293 WI-11: the left column's Conversations section.
 */
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationsSection } from '../ConversationsSection';
import { chooseLeftList, projectListsOf, reloadLeftLists, useLeftLists } from '../../../lib/leftLists';
import { useCommandDeckSelection } from '../../../lib/commandDeckSelection';
import { TestDeckNavigationProvider, type DeckNavigationCall } from '../deck/deckNavigation';
import { resetDeckLayoutStore, useDeckLayoutStore } from '../../../lib/deckLayoutStore';
import { presetLayout } from '../../../lib/paneLayout';
import { usePanesStore } from '../../../lib/panesStore';
import { allRowsByName, queryRowByName, rowByName } from '../../CommandDeck/__tests__/threadRowFixture';

vi.mock('../../Settings/anywhere/machinesApi', () => ({
  MACHINES_QUERY_KEY: ['anywhere-machines'],
  loadMachines: async () => ({ links: [] }),
  setMachineHidden: async () => ({ status: 200, body: {} }),
}));
vi.mock('../../DialogProvider', () => ({
  DialogProvider: ({ children }: { children: ReactNode }) => children,
  useConfirm: () => vi.fn().mockResolvedValue(true),
  useAlert: () => vi.fn().mockResolvedValue(undefined),
}));

const openConversation = vi.fn();
const openConversationBeside = vi.fn();
vi.mock('../deck/useOpenConversation', () => ({
  useOpenConversation: () => openConversation,
  useOpenConversationBeside: () => openConversationBeside,
}));

const conv = (id: number, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  tmuxSession: `conv-${name}`,
  status: 'ended' as const,
  cwd: '/p/alpha',
  issueId: null,
  createdAt: '2026-11-01T00:00:00Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: false,
  title: name,
  ...extra,
});

const rows = [
  conv(1, 'inbox-a'),
  conv(2, 'needs-you', { pendingInputCount: 1 }),
  conv(3, 'settled-1', { settledAt: '2026-11-02T00:00:00.000Z' }),
  conv(4, 'snoozed-1', { snoozedUntil: '2099-01-01T00:00:00.000Z' }),
  conv(5, 'elsewhere', { cwd: '/p/beta' }),
];

let calls: DeckNavigationCall[] = [];

function renderSection(
  selectedProject = 'alpha',
  commandDeckProjects: Array<{ name: string }> = [],
  opts?: {
    extraRegisteredProjects?: Array<{ key: string; name: string; path: string }>;
    extraRows?: Array<ReturnType<typeof conv>>;
  },
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['conversations'], [...rows, ...(opts?.extraRows ?? [])]);
  client.setQueryData(['registered-projects'], [
    { key: 'alpha', name: 'alpha', path: '/p/alpha' },
    { key: 'beta', name: 'beta', path: '/p/beta' },
    ...(opts?.extraRegisteredProjects ?? []),
  ]);
  client.setQueryData(['command-deck-projects'], commandDeckProjects);
  return render(
    <QueryClientProvider client={client}>
      <TestDeckNavigationProvider calls={calls}>
        <ConversationsSection selectedProject={selectedProject} />
      </TestDeckNavigationProvider>
    </QueryClientProvider>,
  );
}

/** Opens the filter menu and picks an entry, or reads one. */
const filterEntry = (testId: string) => {
  if (!screen.queryByTestId('conversations-filter-menu')) fireEvent.click(screen.getByTestId('conversations-filter'));
  return screen.getByTestId(testId);
};
const pickFilter = (testId: string) => fireEvent.click(filterEntry(testId));

beforeEach(() => {
  localStorage.clear();
  reloadLeftLists();
  openConversation.mockClear();
  openConversationBeside.mockClear();
  calls = [];
  resetDeckLayoutStore();
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
  useCommandDeckSelection.setState({ selectedConversation: null, selectedFeature: null });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ConversationsSection (PAN-5293 F-D13)', () => {
  it('Active hides Snoozed and Settled; All shows them', () => {
    renderSection();
    expect(filterEntry('conversation-scope-active')).toHaveAttribute('aria-checked', 'true');
    expect(rowByName('needs-you')).toBeInTheDocument();
    expect(rowByName('inbox-a')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Settled · 1/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Snoozed · 1/ })).not.toBeInTheDocument();

    pickFilter('conversation-scope-all');
    expect(screen.getByRole('button', { name: /Settled · 1/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Snoozed · 1/ })).toBeInTheDocument();
  });

  it('remembers All across remounts', () => {
    const first = renderSection();
    pickFilter('conversation-scope-all');
    first.unmount();
    reloadLeftLists();

    renderSection();
    expect(filterEntry('conversation-scope-all')).toHaveAttribute('aria-checked', 'true');
  });

  it('counts only the project conversations and opens a clicked row', () => {
    renderSection();
    expect(filterEntry('conversation-scope-all')).toHaveTextContent('Everything (4)');
    pickFilter('conversation-scope-active');
    expect(queryRowByName('elsewhere')).not.toBeInTheDocument();

    fireEvent.click(rowByName('inbox-a'));
    expect(openConversation).toHaveBeenCalledWith('inbox-a');
  });
});

describe('ConversationsSection control row (PAN-7480 WI-3)', () => {
  it('has one row with All, Favorites, sort and the filter, outside the element that scrolls the rows', () => {
    renderSection();
    const scroller = screen.getByTestId('left-column-conversations');
    expect(scroller).toContainElement(rowByName('inbox-a'));
    const controls = [
      screen.getByRole('button', { name: 'All' }), screen.getByRole('button', { name: 'Favorites' }),
      screen.getByRole('combobox', { name: 'Sort conversations' }), screen.getByTestId('conversations-filter'),
    ];
    for (const control of controls) expect(scroller).not.toContainElement(control);
    // Its one child is the content that useListScroll watches.
    expect(scroller.children).toHaveLength(1);
  });

  it('marks the filter with a dot and names the choice only when it is not the default', () => {
    renderSection();
    const filter = screen.getByTestId('conversations-filter');
    expect(filter).toHaveAccessibleName('Filter conversations');
    expect(screen.queryByTestId('conversations-filter-dot')).not.toBeInTheDocument();
    pickFilter('conversation-scope-all');
    expect(screen.queryByTestId('conversations-filter-menu')).not.toBeInTheDocument();
    pickFilter('conversation-origin-agents');
    expect(filter).toHaveAttribute('title', 'Filter conversations, now Everything · Started by: Agents');
    expect(screen.getByTestId('conversations-filter-dot')).toBeInTheDocument();
  });

  it('keeps Favorites per project, apart from the workspace page\'s own choice', () => {
    renderSection('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }));
    expect(queryRowByName('inbox-a')).not.toBeInTheDocument();
    expect(localStorage.getItem('mc-conv-tab')).toBeNull();
    cleanup();
    renderSection('beta');
    expect(rowByName('elsewhere')).toBeInTheDocument();
    cleanup();
    reloadLeftLists();
    renderSection('alpha');
    expect(queryRowByName('inbox-a')).not.toBeInTheDocument();
  });

  it('closes its menu when the other tab comes to the front', () => {
    renderSection();
    filterEntry('conversation-scope-all');
    act(() => chooseLeftList('alpha', 'issues'));
    expect(screen.queryByTestId('conversations-filter-menu')).not.toBeInTheDocument();
  });

  it('asks for a project when none is selected', () => {
    renderSection(null as unknown as string);
    expect(screen.getByText('Pick a project to see its conversations and issues')).toBeInTheDocument();
    expect(screen.queryByTestId('conversations-filter')).not.toBeInTheDocument();
  });
});

describe('ConversationsSection deck switch (PAN-5343 H-D2)', () => {
  it('All projects selects the All projects deck', () => {
    renderSection();
    expect(filterEntry('conversation-deck-scope-project')).toHaveAttribute('aria-checked', 'true');
    pickFilter('conversation-deck-scope-all');
    expect(calls).toEqual([{ method: 'selectProject', projectName: '__all-projects__', opts: undefined }]);
  });

  it('This project restores the last project', () => {
    localStorage.setItem('overdeck.ui.lastProjectKey', 'dfai');
    renderSection('__all-projects__');
    expect(filterEntry('conversation-deck-scope-all')).toHaveAttribute('aria-checked', 'true');
    pickFilter('conversation-deck-scope-project');
    expect(calls).toEqual([{ method: 'selectProject', projectName: 'dfai', opts: undefined }]);
  });

  it('This project falls back to the first listed project, then No project', () => {
    const first = renderSection('__all-projects__', [{ name: 'beta' }, { name: 'alpha' }]);
    pickFilter('conversation-deck-scope-project');
    expect(calls.at(-1)).toEqual({ method: 'selectProject', projectName: 'beta', opts: undefined });
    first.unmount();

    renderSection('__all-projects__');
    pickFilter('conversation-deck-scope-project');
    expect(calls.at(-1)).toEqual({ method: 'selectProject', projectName: '__no-project__', opts: undefined });
  });

  it('Ctrl+Click opens beside instead of selecting (PAN-5343 H-D5)', () => {
    renderSection('__all-projects__');
    fireEvent.click(rowByName('elsewhere'), { ctrlKey: true });
    expect(openConversationBeside).toHaveBeenCalledWith('elsewhere');
    expect(openConversation).not.toHaveBeenCalled();
  });

  it('lists every project in the All projects deck, with the full count', () => {
    renderSection('__all-projects__');
    expect(rowByName('elsewhere')).toBeInTheDocument();
    expect(rowByName('inbox-a')).toBeInTheDocument();
    expect(filterEntry('conversation-scope-all')).toHaveTextContent('Everything (5)');
  });

  it('keeps an agent-started cross-project successor shown under Mine, and the All N count matches (PAN-6990)', () => {
    renderSection('__all-projects__', [], {
      extraRows: [
        conv(6, 'root-op', { startedBy: 'operator' }),
        conv(7, 'succ-agent', { cwd: '/p/beta', parentConversationId: 6, startedBy: 'agent' }),
      ],
    });
    expect(rowByName('succ-agent')).toBeInTheDocument();
    expect(filterEntry('conversation-scope-all')).toHaveTextContent('Everything (7)');
  });

  it('a project header opens the project by its deck key, not its registry key (PAN-5883)', () => {
    renderSection('__all-projects__', [], {
      extraRegisteredProjects: [{ key: 'gamma-key', name: 'gamma', path: '/p/gamma' }],
      extraRows: [conv(6, 'gamma-1', { cwd: '/p/gamma' })],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open gamma project' }));
    expect(calls).toEqual([{ method: 'selectProject', projectName: 'gamma', opts: undefined }]);
  });

  it('the This project deck renders no project header buttons', () => {
    renderSection('alpha');
    expect(screen.queryByRole('button', { name: /^Open .* project$/ })).toBeNull();
  });
});

describe('ConversationsSection origin filter (PAN-6825)', () => {
  const originConv = (id: number, name: string, startedBy: 'operator' | 'agent' | 'pipeline' | 'unknown', extra: Record<string, unknown> = {}) =>
    conv(id, name, { startedBy, ...extra });

  function renderOrigin(rowsFixture: Array<ReturnType<typeof conv>>, selectedProject = 'alpha') {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(['conversations'], rowsFixture);
    client.setQueryData(['registered-projects'], [{ key: 'alpha', name: 'alpha', path: '/p/alpha' }]);
    client.setQueryData(['command-deck-projects'], []);
    return render(
      <QueryClientProvider client={client}>
        <TestDeckNavigationProvider calls={calls}>
          <ConversationsSection selectedProject={selectedProject} />
        </TestDeckNavigationProvider>
      </QueryClientProvider>,
    );
  }

  it('Mine shows only the operator row, Agents only the agent row, All shows both, and the choice survives a remount', () => {
    const first = renderOrigin([
      originConv(1, 'op-1', 'operator'),
      originConv(2, 'ag-1', 'agent'),
    ]);
    expect(filterEntry('conversation-origin-mine')).toHaveAttribute('aria-checked', 'true');
    expect(rowByName('op-1')).toBeInTheDocument();
    expect(queryRowByName('ag-1')).not.toBeInTheDocument();

    pickFilter('conversation-origin-agents');
    expect(rowByName('ag-1')).toBeInTheDocument();
    expect(queryRowByName('op-1')).not.toBeInTheDocument();

    pickFilter('conversation-origin-all');
    expect(rowByName('op-1')).toBeInTheDocument();
    expect(rowByName('ag-1')).toBeInTheDocument();
    expect(projectListsOf(useLeftLists.getState(), 'alpha').conversations.origin).toBe('all');

    first.unmount();
    reloadLeftLists();
    renderOrigin([originConv(1, 'op-1', 'operator'), originConv(2, 'ag-1', 'agent')]);
    expect(filterEntry('conversation-origin-all')).toHaveAttribute('aria-checked', 'true');
  });

  it('under Mine, an agent conversation with a pending input renders under Needs you', () => {
    renderOrigin([originConv(1, 'ag-needs-you', 'agent', { pendingInputCount: 1 })]);
    expect(rowByName('ag-needs-you').closest('[data-section]')).toHaveAttribute('data-section', 'needsYou');
  });

  it('under Mine, a selected agent row stays shown even with no pending input', () => {
    useCommandDeckSelection.setState({ selectedConversation: 'ag-selected', selectedFeature: null });
    renderOrigin([originConv(1, 'ag-selected', 'agent')]);
    expect(rowByName('ag-selected')).toBeInTheDocument();
  });

  it('under Mine, an agent-started successor of an operator conversation nests under its parent, never top level', () => {
    renderOrigin([
      originConv(1, 'op-parent', 'operator'),
      originConv(2, 'ag-child', 'agent', { parentConversationId: 1 }),
    ]);
    expect(screen.getByRole('button', { name: 'Hide 1 successor of op-parent' })).toBeInTheDocument();
    expect(screen.getByText('ag-child')).toBeInTheDocument();
  });

  it('with only agent conversations, Mine shows the hidden count, and clicking it shows them and marks All pressed', () => {
    renderOrigin([originConv(1, 'ag-only', 'agent')]);
    const notice = screen.getByTestId('conversation-origin-hidden');
    expect(notice).toHaveTextContent('1 hidden by Mine');
    fireEvent.click(notice);
    expect(rowByName('ag-only')).toBeInTheDocument();
    expect(filterEntry('conversation-origin-all')).toHaveAttribute('aria-checked', 'true');
  });

  it('with scope All and Favorites off, the N under Mine plus the hidden number equals the N under All', () => {
    renderOrigin([
      originConv(1, 'op-1', 'operator'),
      originConv(2, 'ag-1', 'agent'),
      originConv(3, 'ag-2', 'agent'),
    ]);
    pickFilter('conversation-scope-all');
    const mineN = Number(filterEntry('conversation-scope-all').textContent?.match(/\d+/)?.[0]);
    const hiddenN = Number(screen.getByTestId('conversation-origin-hidden').textContent?.match(/\d+/)?.[0]);

    pickFilter('conversation-origin-all');
    const allN = Number(filterEntry('conversation-scope-all').textContent?.match(/\d+/)?.[0]);

    expect(mineN + hiddenN).toBe(allN);
  });

  it('applies the filter in the All projects deck', () => {
    renderOrigin([
      originConv(1, 'op-1', 'operator'),
      originConv(2, 'ag-1', 'agent'),
    ], '__all-projects__');
    expect(rowByName('op-1')).toBeInTheDocument();
    expect(queryRowByName('ag-1')).not.toBeInTheDocument();

    pickFilter('conversation-origin-all');
    expect(rowByName('ag-1')).toBeInTheDocument();
  });

  it('applies the filter in the No project deck', () => {
    renderOrigin([
      originConv(1, 'op-unscoped', 'operator', { cwd: '/p/beta' }),
      originConv(2, 'ag-unscoped', 'agent', { cwd: '/p/beta' }),
    ], '__no-project__');
    expect(rowByName('op-unscoped')).toBeInTheDocument();
    expect(queryRowByName('ag-unscoped')).not.toBeInTheDocument();

    pickFilter('conversation-origin-all');
    expect(rowByName('ag-unscoped')).toBeInTheDocument();
  });

  it('never touches the palette filter\'s own storage key', () => {
    renderOrigin([originConv(1, 'op-1', 'operator'), originConv(2, 'ag-1', 'agent')]);
    pickFilter('conversation-origin-agents');
    pickFilter('conversation-origin-all');
    expect(localStorage.getItem('overdeck.ui.paletteConversationsOrigin')).toBeNull();
  });
});

describe('ConversationsSection pane badges (PAN-5343 H-D18)', () => {
  const agentPane = (paneId: string, conversationId: string) => ({ paneId, paneType: 'agent' as const, label: conversationId, createdAt: 1, conversationId });

  function seedDeck(layout: ReturnType<typeof presetLayout> | null) {
    usePanesStore.setState({
      panesByWorkspace: { alpha: [agentPane('p1', 'needs-you'), agentPane('p2', 'inbox-a')] },
      activePaneByWorkspace: { alpha: 'p1' },
    });
    useDeckLayoutStore.setState({ layoutByDeck: { alpha: layout }, focusHistoryByDeck: {} });
  }

  const badgeIn = (title: string) => rowByName(title).querySelector('[data-testid="conversation-pane-slot"]');

  it('numbers the rows shown in a 2-leaf layout and leaves other rows unbadged', () => {
    seedDeck(presetLayout(['p1', 'p2'], 2));
    renderSection();
    expect(badgeIn('inbox-a')).toHaveTextContent('2');
    expect(badgeIn('needs-you')).toHaveTextContent('1');
    pickFilter('conversation-scope-all');
    expect(screen.getAllByTestId('conversation-pane-slot')).toHaveLength(2);
  });

  it('shows no badge with a null layout', () => {
    seedDeck(null);
    renderSection();
    expect(screen.queryByTestId('conversation-pane-slot')).not.toBeInTheDocument();
  });

  it('drops the badge when the layout goes back to null', () => {
    seedDeck(presetLayout(['p1', 'p2'], 2));
    renderSection();
    expect(badgeIn('inbox-a')).toHaveTextContent('2');
    act(() => { useDeckLayoutStore.getState().setLayout('alpha', null); });
    expect(screen.queryByTestId('conversation-pane-slot')).not.toBeInTheDocument();
  });
});

describe('Escape in the filter menu (PAN-7480)', () => {
  it('closes the menu and keeps the selected conversations; the next one clears them', () => {
    renderSection();
    fireEvent.click(rowByName('inbox-a'), { shiftKey: true });
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('conversations-filter'));
    fireEvent.keyDown(screen.getByTestId('conversation-scope-active'), { key: 'Escape' });
    expect(screen.queryByTestId('conversations-filter-menu')).not.toBeInTheDocument();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    fireEvent.keyDown(rowByName('inbox-a'), { key: 'Escape' });
    expect(screen.queryByText('1 selected')).not.toBeInTheDocument();
  });
});
