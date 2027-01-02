/**
 * Tests for ConversationList rename UI and updateConversationTitle API helper.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useRef } from 'react';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConversationList, updateConversationTitle } from '../ConversationList';
import { __resetTriageUndoStackForTests } from '../useConversationMutations';
import { DialogProvider } from '../../DialogProvider';
import { useDashboardStore } from '../../../lib/store';
import { allRowsByName, queryRowByName, rowByName } from './threadRowFixture';

// PAN-4650: the hidden-machines footer reads the machine list; keep it off the fetch these tests count.
vi.mock('../../Settings/anywhere/machinesApi', () => ({
  MACHINES_QUERY_KEY: ['anywhere-machines'],
  loadMachines: async () => ({ links: [] }),
  setMachineHidden: async () => ({ status: 200, body: {} }),
}));
// PAN-5541: withPendingAgentRequests polls the shared agent-requests feed; keep it off the fetch these tests count.
vi.mock('../../../lib/useDecisions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/useDecisions')>()),
  usePendingAgentRequestDecisions: () => ({ decisions: [], isFetched: true }),
  // PAN-5681: the pane-choice fold reads the shared pending-input feed; same reason.
  useConversationPendingInputRows: () => [],
}));
vi.mock('../../DialogProvider', () => ({
  DialogProvider: ({ children }: { children: React.ReactNode }) => children,
  useConfirm: () => vi.fn().mockResolvedValue(true),
  useAlert: () => vi.fn().mockResolvedValue(undefined),
}));

vi.mock('lucide-react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('lucide-react')>();
  return {
    ...actual,
    Circle: (props: Record<string, unknown>) => <svg data-testid="conversation-dot" {...props} />,
    Loader2: (props: Record<string, unknown>) => <svg data-testid="conversation-spinner" {...props} />,
    Archive: () => <svg />,
    Copy: () => <svg />,
    Check: () => <svg />,
    X: () => <svg />,
    Pencil: () => <svg />,
    Star: () => <svg />,
  };
});

vi.mock('../styles/command-deck.module.css', () => ({
  default: {
    conversationList: 'conversationList',
    conversationItem: 'conversationItem',
    conversationItemSelected: 'conversationItemSelected',
    conversationName: 'conversationName',
    conversationNameInput: 'conversationNameInput',
    conversationEditBtn: 'conversationEditBtn',
    conversationArchiveBtn: 'conversationArchiveBtn',
    conversationCopyBtn: 'conversationCopyBtn',
    conversationStopBtn: 'conversationStopBtn',
    conversationDot: 'conversationDot',
    conversationWorkingSpinner: 'conversationWorkingSpinner',
    conversationEmpty: 'conversationEmpty',
    skeletonList: 'skeletonList',
    skeletonItem: 'skeletonItem',
    featureCost: 'featureCost',
    convProjectGroupHeader: 'convProjectGroupHeader',
    convProjectGroupOpen: 'convProjectGroupOpen',
  },
}));

const mockConversation = {
  id: 1,
  name: 'test-conv',
  tmuxSession: 'test-session',
  status: 'ended' as const,
  cwd: '/home/user',
  issueId: null,
  createdAt: '2024-01-01T00:00:00Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: false,
  isWorking: false,
  title: 'My Test Conversation',
};

const secondMockConversation = {
  ...mockConversation,
  id: 2,
  name: 'second-conv',
  tmuxSession: 'test-session-2',
  title: 'Second Test Conversation',
};

function makeClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  client.setQueryData(['conversations'], [mockConversation]);
  // PAN-1577: pre-seed so ConversationList's registered-projects query (for
  // each row's Move submenu) doesn't fire an extra real fetch in these tests.
  client.setQueryData(['registered-projects'], []);
  return client;
}

function renderList(props?: { selectedConversation?: string | null }) {
  const client = makeClient();
  render(
    <DialogProvider>
      <QueryClientProvider client={client}>
        <ConversationList
          selectedConversation={props?.selectedConversation ?? null}
          onSelectConversation={() => {}}
        />
      </QueryClientProvider>
    </DialogProvider>,
  );
  return client;
}

// ─── updateConversationTitle unit tests ───────────────────────────────────────

describe('updateConversationTitle', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('calls PATCH endpoint with the correct URL and body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    await updateConversationTitle('my-conv', 'New Title');
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      '/api/conversations/my-conv',
      expect.objectContaining({
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'New Title' }),
      }),
    );
  });

  it('URL-encodes the conversation name', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    await updateConversationTitle('my conv/special', 'Title');
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      '/api/conversations/my%20conv%2Fspecial',
      expect.objectContaining({ method: 'PATCH' }),
    );
  });

  it('throws when the server returns a non-ok response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    await expect(updateConversationTitle('my-conv', 'New Title')).rejects.toThrow(
      'Failed to update conversation title',
    );
  });
});

// ─── ConversationList rename flow ─────────────────────────────────────────────

describe('ConversationList rename flow', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the conversation title', () => {
    renderList();
    expect(screen.getByText('My Test Conversation')).toBeInTheDocument();
  });

  it('names the harness and model on the provider tag at the end of the meta line (PAN-6564, PAN-7110 D-11)', () => {
    const client = makeClient();
    client.setQueryData(['conversations'], [{
      ...mockConversation,
      harness: 'codex',
      model: 'gpt-5.5-codex',
    }]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} />
        </QueryClientProvider>
      </DialogProvider>,
    );

    const tag = screen.getByTestId('conversation-provider-tag');
    expect(tag).toHaveTextContent('GPT-5.5');
    expect(tag.getAttribute('title')).toBe('Harness Codex · Model GPT-5.5 (gpt-5.5-codex)');
    expect(screen.getByTestId('conversation-meta-line')).toContainElement(tag);
    expect(within(screen.getByTestId('conversation-meta-line')).queryByText('Codex')).toBeNull();
  });

  it('renders a spinner for actively working conversations', () => {
    const client = makeClient();
    client.setQueryData(['conversations'], [{ ...mockConversation, sessionAlive: true, isWorking: true }]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} />
        </QueryClientProvider>
      </DialogProvider>,
    );
    expect(screen.getByTestId('conversation-spinner')).toBeInTheDocument();
    expect(screen.queryByTestId('conversation-dot')).not.toBeInTheDocument();
  });

  it('renders a dot for alive but idle conversations', () => {
    const client = makeClient();
    client.setQueryData(['conversations'], [{ ...mockConversation, sessionAlive: true, isWorking: false }]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} />
        </QueryClientProvider>
      </DialogProvider>,
    );
    expect(screen.getByTestId('conversation-dot')).toBeInTheDocument();
    expect(screen.queryByTestId('conversation-spinner')).not.toBeInTheDocument();
  });

  it('shows an edit input with the current title when the pencil button is clicked', () => {
    renderList();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue('My Test Conversation');
  });

  it('commits rename via Enter key', async () => {
    renderList();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: 'Renamed Title' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        '/api/conversations/test-conv',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ title: 'Renamed Title' }),
        }),
      );
    });
  });

  it('closes the input after pressing Enter', async () => {
    renderList();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.queryByRole('textbox', { name: 'Rename test-conv' })).not.toBeInTheDocument();
    });
  });

  it('cancels rename via Escape key', () => {
    renderList();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: 'Discarded' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'Rename test-conv' })).not.toBeInTheDocument();
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith(
      expect.stringContaining('test-conv'),
      expect.objectContaining({ method: 'PATCH' }),
    );
  });

  it('commits rename on blur', async () => {
    renderList();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: 'Blurred Title' } });
    fireEvent.blur(input);
    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        '/api/conversations/test-conv',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ title: 'Blurred Title' }),
        }),
      );
    });
  });

  it('does not call API when title is empty', () => {
    renderList();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith(
      expect.stringContaining('test-conv'),
      expect.objectContaining({ method: 'PATCH' }),
    );
  });

  it('does not call API when title is whitespace only', () => {
    renderList();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith(
      expect.stringContaining('test-conv'),
      expect.objectContaining({ method: 'PATCH' }),
    );
  });

  it('does not call API when title is unchanged', () => {
    renderList();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    // title is already 'My Test Conversation', don't change it
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith(
      expect.stringContaining('test-conv'),
      expect.objectContaining({ method: 'PATCH' }),
    );
  });

  it('prevents double-commit when Enter is followed by blur', async () => {
    renderList();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: 'Once Only' } });

    // Enter commits; blur fires before React can re-render (simulates real browser race)
    act(() => {
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.blur(input);
    });

    await waitFor(() => {
      const patchCalls = vi.mocked(fetch).mock.calls.filter(
        ([url, opts]) =>
          typeof url === 'string' &&
          url.includes('test-conv') &&
          (opts as RequestInit)?.method === 'PATCH',
      );
      expect(patchCalls).toHaveLength(1);
    });
  });

  it('resets the committed guard when a new edit session starts', async () => {
    renderList();

    // First rename
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input1 = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input1, { target: { value: 'First Rename' } });
    fireEvent.keyDown(input1, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    // Second rename — the guard must have been reset when startEditing was called
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input2 = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input2, { target: { value: 'Second Rename' } });
    fireEvent.keyDown(input2, { key: 'Enter' });

    await waitFor(() => {
      const patchCalls = vi.mocked(fetch).mock.calls.filter(
        ([url, opts]) =>
          typeof url === 'string' &&
          url.includes('test-conv') &&
          (opts as RequestInit)?.method === 'PATCH',
      );
      expect(patchCalls).toHaveLength(2);
    });
  });

  it('allows favoriting another conversation while one favorite request is pending', async () => {
    const pendingResponses: Array<() => void> = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => new Promise((resolve) => {
      pendingResponses.push(() => resolve({ ok: true }));
    })));

    const client = makeClient();
    client.setQueryData(['conversations'], [mockConversation, secondMockConversation]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} />
        </QueryClientProvider>
      </DialogProvider>,
    );

    fireEvent.click(screen.getByLabelText('Favorite My Test Conversation'));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByLabelText('Favorite Second Test Conversation'));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2));

    pendingResponses.forEach((resolve) => resolve());
  });

  it('ignores repeated favorite clicks for the same pending conversation', async () => {
    let resolveResponse: (() => void) | undefined;
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => new Promise((resolve) => {
      resolveResponse = () => resolve({ ok: true });
    })));

    renderList();

    fireEvent.click(screen.getByLabelText('Favorite My Test Conversation'));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByLabelText('Unfavorite My Test Conversation'));
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);

    resolveResponse?.();
  });
});

// ─── Move menu (PAN-1577) ──────────────────────────────────────────────────

describe('ConversationList move flow (PAN-1577)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (typeof url === 'string' && url.endsWith('/move')) {
        return Promise.resolve({ ok: true, json: async () => ({ projectKey: 'myn' }) });
      }
      // Background refetches (e.g. onSettled's invalidateQueries) hit /api/conversations —
      // must resolve to an array or ConversationList's memo chain throws.
      return Promise.resolve({ ok: true, json: async () => [mockConversation] });
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderWithProjects() {
    const client = makeClient();
    client.setQueryData(['registered-projects'], [
      { key: 'krux', name: 'Krux', path: '/home/user/Projects/krux' },
      { key: 'myn', name: 'MYN', path: '/home/user/Projects/myn' },
    ]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} />
        </QueryClientProvider>
      </DialogProvider>,
    );
    return client;
  }

  it('exposes a Move item with a project picker from the 3-dot menu (ac1)', () => {
    renderWithProjects();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Move/ }));

    expect(screen.getByRole('menuitem', { name: 'Krux' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'MYN' })).toBeInTheDocument();
  });

  it('exposes a Move item with a project picker from right-click (ac1)', () => {
    renderWithProjects();
    fireEvent.contextMenu(rowByName('test-conv'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Move/ }));

    expect(screen.getByRole('menuitem', { name: 'Krux' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'MYN' })).toBeInTheDocument();
  });

  it('disables the conversation\'s current project in the picker (ac2)', () => {
    const client = makeClient();
    client.setQueryData(['conversations'], [{ ...mockConversation, projectKey: 'krux' }]);
    client.setQueryData(['registered-projects'], [
      { key: 'krux', name: 'Krux', path: '/home/user/Projects/krux' },
      { key: 'myn', name: 'MYN', path: '/home/user/Projects/myn' },
    ]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} />
        </QueryClientProvider>
      </DialogProvider>,
    );
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Move/ }));

    expect(screen.getByRole('menuitem', { name: 'Krux' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'MYN' })).not.toBeDisabled();
  });

  it('disables the cwd-derived project in the picker when there is no explicit override (review fix: effective resolution)', () => {
    const client = makeClient();
    // No projectKey override -- this conversation is only ever grouped into
    // Krux via cwd inference, which the picker's disabled-state check must
    // also honor (previously it only compared the raw, nullable projectKey).
    client.setQueryData(['conversations'], [{ ...mockConversation, cwd: '/home/user/Projects/krux/sub', projectKey: null }]);
    client.setQueryData(['registered-projects'], [
      { key: 'krux', name: 'Krux', path: '/home/user/Projects/krux' },
      { key: 'myn', name: 'MYN', path: '/home/user/Projects/myn' },
    ]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} />
        </QueryClientProvider>
      </DialogProvider>,
    );
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Move/ }));

    expect(screen.getByRole('menuitem', { name: 'Krux' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'MYN' })).not.toBeDisabled();
  });

  it('moves the conversation via the shared mutation when another project is selected (ac2)', async () => {
    renderWithProjects();
    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Move/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'MYN' }));

    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        '/api/conversations/test-conv/move',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ projectKey: 'myn' }),
        }),
      );
    });
  });
});

// ─── Drag-drop move (PAN-1577) ─────────────────────────────────────────────

describe('ConversationRow drag source (PAN-1577, retired by PAN-5293 F-D20)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Its only drop target was the Sidebar's project rail; the row menu's
  // Move submenu replaces drag-to-project (ConversationRow.test.tsx).
  it('is no longer draggable', () => {
    const client = makeClient();
    client.setQueryData(['conversations'], [{ ...mockConversation, projectKey: 'krux' }]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} />
        </QueryClientProvider>
      </DialogProvider>,
    );

    expect(rowByName('test-conv')).not.toHaveAttribute('draggable');
  });
});

describe('ConversationList nesting (PAN-4223 WI-10)', () => {
  const parent = { ...mockConversation, id: 10, name: 'orchestrator', tmuxSession: 'conv-orchestrator', title: 'Orchestrator' };
  function lane(id: number, extra: Record<string, unknown> = {}) {
    return {
      ...mockConversation,
      id,
      name: `lane-${id}`,
      tmuxSession: `conv-lane-${id}`,
      title: `Lane ${id}`,
      createdAt: `2024-01-01T00:0${id % 10}:00Z`,
      parentConversationId: 10,
      gauntletRun: 'hotel',
      laneKey: `k${id}`,
      laneRole: 'builder',
      laneIteration: 1,
      ...extra,
    };
  }

  function renderRows(rows: unknown[], selectedConversation: string | null = null) {
    const client = makeClient();
    client.setQueryData(['conversations'], rows);
    return render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={selectedConversation} onSelectConversation={() => {}} />
        </QueryClientProvider>
      </DialogProvider>,
    );
  }

  beforeEach(() => {
    localStorage.removeItem('commandDeck.groups.collapsed');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders one toggle and three nested lanes; the toggle collapses them and persists the choice', () => {
    renderRows([parent, lane(11, { sessionAlive: true, status: 'active' }), lane(12), lane(13)]);
    expect(screen.getByRole('button', { name: 'Show 3 lanes of Orchestrator' })).toBeInTheDocument();
    expect(queryRowByName('lane-12')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show 3 lanes of Orchestrator' }));
    expect(rowByName('lane-11')).toBeInTheDocument();
    expect(rowByName('lane-12')).toBeInTheDocument();
    expect(rowByName('lane-13')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide 3 lanes of Orchestrator' })).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Hide 3 lanes of Orchestrator' }));
    expect(queryRowByName('lane-12')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show 3 lanes of Orchestrator' })).toHaveAttribute('aria-expanded', 'false');
    expect(JSON.parse(localStorage.getItem('commandDeck.groups.collapsed') ?? '[]')).toEqual(['orchestrator']);
  });

  it('virtualizes an expanded 100-lane group into flat rows', () => {
    const lanes = Array.from({ length: 100 }, (_, index) => lane(11 + index));
    renderRows([parent, ...lanes, lane(200, { parentConversationId: 11 })]);

    fireEvent.click(screen.getByRole('button', { name: /^Show \d+ lanes/ }));

    const toggle = screen.getByRole('button', { name: /^Hide / });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const mounted = document.querySelectorAll('[data-component="conversation-list-rows"] [data-index]').length;
    expect(mounted).toBeGreaterThan(10);
    expect(mounted).toBeLessThan(50);
    const nested = document.querySelector('[data-component="conversation-list-rows"] [data-row-kind="lane"]');
    expect(nested).not.toBeNull();
    expect(nested!.closest('[data-section]')).not.toBeNull();
  });

  it('toggles disclosure with Enter and Space', async () => {
    renderRows([parent, lane(11)]);
    const user = userEvent.setup();
    const toggle = screen.getByRole('button', { name: 'Show 1 lane of Orchestrator' });
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(rowByName('lane-11')).toBeInTheDocument();
    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(queryRowByName('lane-11')).not.toBeInTheDocument();
  });

  it('opens a group with a working successor by default', () => {
    const successor = { ...mockConversation, id: 20, name: 'successor', tmuxSession: 'conv-successor', title: 'Successor', parentConversationId: 10, sessionAlive: true, status: 'active', isWorking: true };
    renderRows([parent, successor]);
    expect(screen.getByRole('button', { name: 'Hide 1 successor · 1 working of Orchestrator' })).toBeInTheDocument();
    expect(screen.getByText('Successor')).toBeInTheDocument();
  });

  it('collapses a group whose descendants have all ended', () => {
    renderRows([parent, lane(11, { laneReport: { seq: 1, at: 'x', status: 'done' } }), lane(12)]);
    expect(screen.getByRole('button', { name: 'Show 2 lanes · 1 reported of Orchestrator' })).toBeInTheDocument();
    expect(queryRowByName('lane-11')).not.toBeInTheDocument();
  });

  it('still renders when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    renderRows([parent, lane(11, { sessionAlive: true, status: 'active' })]);
    const toggle = screen.getByRole('button', { name: 'Show 1 lane of Orchestrator' });
    fireEvent.click(toggle);
    expect(rowByName('lane-11')).toBeInTheDocument();
  });

  it('expands a group with a successor that needs you', () => {
    const successor = { ...mockConversation, id: 21, name: 'successor', tmuxSession: 'conv-successor', title: 'Successor', parentConversationId: 10, pendingInputCount: 1 };
    renderRows([parent, successor]);
    expect(screen.getByRole('button', { name: 'Hide 1 successor · 1 needs you of Orchestrator' })).toBeInTheDocument();
    expect(screen.getByText('Successor')).toBeInTheDocument();
  });

  it('shows only the selected descendant when a collapsed group has a selection', () => {
    localStorage.setItem('commandDeck.groups.collapsed', JSON.stringify(['orchestrator']));
    const successorA = { ...mockConversation, id: 22, name: 'successor-a', tmuxSession: 'conv-successor-a', title: 'Successor A', parentConversationId: 10 };
    const successorB = { ...mockConversation, id: 23, name: 'successor-b', tmuxSession: 'conv-successor-b', title: 'Successor B', parentConversationId: 10 };
    renderRows([parent, successorA, successorB], 'successor-a');
    expect(screen.getByRole('button', { name: 'Show 2 successors of Orchestrator' })).toBeInTheDocument();
    expect(screen.getByText('Successor A')).toBeInTheDocument();
    expect(screen.queryByText('Successor B')).not.toBeInTheDocument();
  });

  it('shows a finished successor without a click', () => {
    const successor = { ...mockConversation, id: 24, name: 'successor', tmuxSession: 'conv-successor', title: 'Successor', parentConversationId: 10 };
    renderRows([parent, successor]);
    expect(screen.getByRole('button', { name: 'Hide 1 successor of Orchestrator' })).toBeInTheDocument();
    expect(screen.getByText('Successor')).toBeInTheDocument();
  });

  it('opens a group that mixes lanes and a successor', () => {
    const successor = { ...mockConversation, id: 25, name: 'mixed-successor', tmuxSession: 'conv-mixed-successor', title: 'Mixed Successor', parentConversationId: 10 };
    renderRows([parent, lane(11), successor]);
    expect(rowByName('lane-11')).toBeInTheDocument();
    expect(screen.getByText('Mixed Successor')).toBeInTheDocument();
  });

  it('keeps a successor group closed after a reload', () => {
    const successor = { ...mockConversation, id: 26, name: 'successor', tmuxSession: 'conv-successor', title: 'Successor', parentConversationId: 10 };
    const { unmount } = renderRows([parent, successor]);
    fireEvent.click(screen.getByRole('button', { name: 'Hide 1 successor of Orchestrator' }));
    unmount();

    renderRows([parent, successor]);
    expect(screen.getByRole('button', { name: 'Show 1 successor of Orchestrator' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Successor')).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('commandDeck.groups.collapsed') ?? '[]')).toEqual(['orchestrator']);
  });

  it('opens a successor group in the Settled section', () => {
    localStorage.removeItem('commandDeck.sections.expanded');
    const settledParent = { ...parent, settledAt: '2026-09-01T00:00:00.000Z' };
    const successor = { ...mockConversation, id: 27, name: 'settled-successor', tmuxSession: 'conv-settled-successor', title: 'Settled Successor', parentConversationId: 10 };
    renderRows([settledParent, successor]);

    fireEvent.click(screen.getByRole('button', { name: /Settled · 1/ }));
    expect(screen.getByText('Settled Successor')).toBeInTheDocument();
    localStorage.removeItem('commandDeck.sections.expanded');
  });
});

describe('ConversationList sections (PAN-4639 WI-5)', () => {
  function triageConv(id: number, name: string, extra: Record<string, unknown> = {}) {
    return {
      ...mockConversation,
      id,
      name,
      tmuxSession: `conv-${name}`,
      title: name,
      createdAt: `2026-10-05T00:0${id}:00.000Z`,
      // Keep the poll interval off the 2s "pending spawn" branch for the
      // fake-timer test — an ended row with sessionAlive false counts as
      // pending spawn and would refetch every 2s under advanced timers.
      endedAt: '2026-10-05T09:00:00.000Z',
      ...extra,
    };
  }

  function renderRows(rows: unknown[], scope?: 'active' | 'all') {
    const client = makeClient();
    client.setQueryData(['conversations'], rows);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} scope={scope} />
        </QueryClientProvider>
      </DialogProvider>,
    );
    return client;
  }

  beforeEach(() => {
    localStorage.removeItem('commandDeck.sections.expanded');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('list-sections.ac1: the needsYou wrapper renders above the inbox wrapper and contains the pending conversation', () => {
    renderRows([
      triageConv(1, 'plain-a'),
      triageConv(2, 'needs-you', { pendingInputCount: 1 }),
      triageConv(3, 'plain-b'),
    ]);
    const needsYouRow = rowByName('needs-you').closest('[data-section]');
    const inboxRow = rowByName('plain-a').closest('[data-section]');
    expect(needsYouRow).toHaveAttribute('data-section', 'needsYou');
    expect(inboxRow).toHaveAttribute('data-section', 'inbox');
    // needsYouRow precedes inboxRow in document order.
    expect(needsYouRow!.compareDocumentPosition(inboxRow!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('scope active shows Needs you and Inbox but not Snoozed or Settled (PAN-5293 F-D13)', () => {
    renderRows([
      triageConv(1, 'plain-a'),
      triageConv(2, 'needs-you', { pendingInputCount: 1 }),
      triageConv(3, 'settled-1', { settledAt: '2026-09-01T00:00:00.000Z' }),
      triageConv(4, 'snoozed-1', { snoozedUntil: '2099-01-01T00:00:00.000Z' }),
    ], 'active');
    expect(rowByName('needs-you')).toBeInTheDocument();
    expect(rowByName('plain-a')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Settled · 1/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Snoozed · 1/ })).not.toBeInTheDocument();
  });

  it('without a scope (WorkspaceView) all four sections render as before', () => {
    renderRows([
      triageConv(1, 'plain-a'),
      triageConv(2, 'needs-you', { pendingInputCount: 1 }),
      triageConv(3, 'settled-1', { settledAt: '2026-09-01T00:00:00.000Z' }),
      triageConv(4, 'snoozed-1', { snoozedUntil: '2099-01-01T00:00:00.000Z' }),
    ]);
    expect(rowByName('needs-you').closest('[data-section]')).toHaveAttribute('data-section', 'needsYou');
    expect(rowByName('plain-a').closest('[data-section]')).toHaveAttribute('data-section', 'inbox');
    expect(screen.getByRole('button', { name: /Settled · 1/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Snoozed · 1/ })).toBeInTheDocument();
  });

  it('list-sections.ac2: Snoozed and Settled headers render collapsed, with their rows hidden until clicked', () => {
    renderRows([
      triageConv(1, 'settled-1', { settledAt: '2026-09-01T00:00:00.000Z' }),
      triageConv(2, 'snoozed-1', { snoozedUntil: '2099-01-01T00:00:00.000Z' }),
    ]);
    const settledHeader = screen.getByRole('button', { name: /Settled · 1/ });
    const snoozedHeader = screen.getByRole('button', { name: /Snoozed · 1/ });
    expect(settledHeader).toHaveAttribute('aria-expanded', 'false');
    expect(snoozedHeader).toHaveAttribute('aria-expanded', 'false');
    expect(queryRowByName('settled-1')).not.toBeInTheDocument();
    expect(queryRowByName('snoozed-1')).not.toBeInTheDocument();

    fireEvent.click(settledHeader);
    expect(rowByName('settled-1')).toBeInTheDocument();
    expect(settledHeader).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(snoozedHeader);
    expect(rowByName('snoozed-1')).toBeInTheDocument();
  });

  it('list-sections.ac3: a snoozed row moves to inbox once its wake time passes, driven only by the 30s tick', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-05T10:00:00.000Z'));
    const rows = [triageConv(1, 'wakes-soon', { snoozedUntil: '2026-10-05T10:00:05.000Z' })];
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(rows)));

    renderRows(rows);
    expect(screen.getByRole('button', { name: /Snoozed · 1/ })).toBeInTheDocument();
    expect(queryRowByName('wakes-soon')).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(screen.queryByRole('button', { name: /Snoozed/ })).not.toBeInTheDocument();
    expect(rowByName('wakes-soon')).toBeInTheDocument();
  });

  describe('a settled row under the mouse (PAN-7712)', () => {
    const settled = (id: number, name: string, day: number, extra: Record<string, unknown> = {}) =>
      triageConv(id, name, { settledAt: `2026-09-0${day}T00:00:00.000Z`, settleReason: 'merge', ...extra });
    const rows = (wokenFields: Record<string, unknown> = {}) => [settled(1, 'newer', 3), settled(2, 'under-mouse', 2, wokenFields), settled(3, 'older', 1)];
    const wake = { settledAt: null, settleReason: null };
    const order = () => [...document.querySelectorAll('[data-conversation-name]')].map((el) => el.getAttribute('data-conversation-name'));
    const enter = (name: string, pointerType: string) => fireEvent.pointerOver(rowByName(name), { pointerType });
    const update = (client: QueryClient, next: unknown[]) => act(async () => {
      client.setQueryData(['conversations'], next);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    beforeEach(() => {
      localStorage.setItem('commandDeck.sections.expanded', JSON.stringify(['settled']));
      vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(
        url === '/api/conversations/triage' ? { conversations: [], notFound: [], rejected: [] } : url.startsWith('/api/conversations') ? rows(wake) : [])));
    });
    afterEach(() => vi.unstubAllGlobals());

    it('keeps its place when the conversation wakes, and moves to Inbox when the mouse leaves', async () => {
      const client = renderRows(rows());
      enter('under-mouse', 'mouse');
      await update(client, rows(wake));
      expect(order()).toEqual(['newer', 'under-mouse', 'older']);

      fireEvent.pointerLeave(document.querySelector('[data-component="conversation-list-rows"]')!, { pointerType: 'mouse' });
      expect(order()).toEqual(['under-mouse', 'newer', 'older']);
    });

    it('moves when the mouse goes to another row', async () => {
      const client = renderRows(rows());
      enter('under-mouse', 'mouse');
      await update(client, rows(wake));
      enter('older', 'mouse');
      expect(order()).toEqual(['under-mouse', 'newer', 'older']);
    });

    it('moves at once under a finger', async () => {
      const client = renderRows(rows());
      enter('under-mouse', 'touch');
      await update(client, rows(wake));
      expect(order()).toEqual(['under-mouse', 'newer', 'older']);
    });

    it('moves at once when the user unsettles it there', async () => {
      renderRows(rows());
      enter('under-mouse', 'mouse');
      fireEvent.click(screen.getByRole('checkbox', { name: /Unsettle under-mouse/ }));
      await waitFor(() => expect(order()).toEqual(['under-mouse', 'newer', 'older']));
    });
  });

  it('shows "Inbox clear" when only Snoozed/Settled have rows', () => {
    renderRows([triageConv(1, 'settled-1', { settledAt: '2026-09-01T00:00:00.000Z' })]);
    expect(screen.getByText('Inbox clear')).toBeInTheDocument();
  });

  it('shows the generic empty message when there are no conversations at all', () => {
    renderRows([]);
    expect(screen.getByText('No conversations yet')).toBeInTheDocument();
  });
});

describe('origin filter (PAN-6825)', () => {
  function originConv(id: number, name: string, startedBy: 'operator' | 'agent' | 'pipeline' | 'unknown', extra: Record<string, unknown> = {}) {
    return {
      ...mockConversation,
      id,
      name,
      tmuxSession: `conv-${name}`,
      title: name,
      startedBy,
      createdAt: `2026-10-05T00:0${id}:00.000Z`,
      endedAt: '2026-10-05T09:00:00.000Z',
      ...extra,
    };
  }

  function renderOrigin(rows: unknown[], props?: { scope?: 'active' | 'all'; originFilter?: 'mine' | 'agents' | 'all'; onShowAllOrigins?: () => void; tab?: 'favorites' }) {
    const client = makeClient();
    client.setQueryData(['conversations'], rows);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList
            selectedConversation={null}
            onSelectConversation={() => {}}
            scope={props?.scope}
            originFilter={props?.originFilter}
            onShowAllOrigins={props?.onShowAllOrigins}
          />
        </QueryClientProvider>
      </DialogProvider>,
    );
    if (props?.tab === 'favorites') fireEvent.click(screen.getByRole('button', { name: /Favorites/ }));
    return client;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    // The Favorites-tab test leaves mc-conv-tab set; clear it so later tests start on 'all'.
    localStorage.removeItem('mc-conv-tab');
  });

  it('renders an agent-started row when no originFilter prop is given', () => {
    renderOrigin([originConv(1, 'agent-row', 'agent')]);
    expect(rowByName('agent-row')).toBeInTheDocument();
  });

  it('Mine hides an agent row in the Inbox and shows "1 hidden by Mine · Show all"', () => {
    renderOrigin([
      originConv(1, 'operator-row', 'operator'),
      originConv(2, 'agent-row', 'agent'),
    ], { originFilter: 'mine', onShowAllOrigins: () => {} });

    expect(rowByName('operator-row')).toBeInTheDocument();
    expect(queryRowByName('agent-row')).not.toBeInTheDocument();
    expect(screen.getByTestId('conversation-origin-hidden')).toHaveTextContent('1 hidden by Mine');
    expect(screen.getByTestId('conversation-origin-hidden')).toHaveTextContent('Show all');
  });

  it('a settled agent row stays uncounted under scope active, Mine, and reads "No conversations started by you"', () => {
    renderOrigin(
      [originConv(1, 'settled-agent', 'agent', { settledAt: '2026-09-01T00:00:00.000Z' })],
      { scope: 'active', originFilter: 'mine', onShowAllOrigins: () => {} },
    );

    expect(screen.getByText('No conversations started by you')).toBeInTheDocument();
    expect(screen.queryByTestId('conversation-origin-hidden')).not.toBeInTheDocument();
  });

  it('Favorites with only an agent-started favorite reads "No favorites started by you" under Mine', () => {
    renderOrigin(
      [originConv(1, 'fav-agent', 'agent', { isFavorited: true })],
      { originFilter: 'mine', onShowAllOrigins: () => {}, tab: 'favorites' },
    );

    expect(screen.getByText('No favorites started by you')).toBeInTheDocument();
  });

  it('keeps its own Favorites choice and one flowing block when its caller passes none of the pane props (PAN-7480)', () => {
    renderOrigin([originConv(1, 'plain', 'operator')], { tab: 'favorites' });
    expect(localStorage.getItem('mc-conv-tab')).toBe('favorites');
    expect(queryRowByName('plain')).not.toBeInTheDocument();
    expect(screen.queryByTestId('left-column-conversations')).not.toBeInTheDocument();
    const controls = screen.getByRole('combobox', { name: 'Sort conversations' }).parentElement!;
    expect(controls).toContainElement(screen.getByRole('button', { name: 'All' }));
    expect(controls.lastElementChild).toBe(screen.getByRole('combobox', { name: 'Sort conversations' }));
  });

  it('shows both "Inbox clear" and "1 hidden by Mine · Show all" with a settled operator row and an Inbox agent row', () => {
    renderOrigin([
      originConv(1, 'settled-operator', 'operator', { settledAt: '2026-09-01T00:00:00.000Z' }),
      originConv(2, 'inbox-agent', 'agent'),
    ], { originFilter: 'mine', onShowAllOrigins: () => {} });

    expect(screen.getByText('Inbox clear')).toBeInTheDocument();
    expect(screen.getByTestId('conversation-origin-hidden')).toHaveTextContent('1 hidden by Mine');
  });
});

describe('Cmd/Ctrl+Z undo (PAN-4639 WI-9)', () => {
  beforeEach(() => {
    __resetTriageUndoStackForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetTriageUndoStackForTests();
  });

  function triageRequestBodies(fetchMock: ReturnType<typeof vi.fn>): unknown[] {
    return fetchMock.mock.calls
      .filter(([url]: [string]) => url === '/api/conversations/triage')
      .map(([, init]: [string, RequestInit]) => JSON.parse(init.body as string));
  }

  it('keyboard-undo.ac1: Ctrl+Z after settling via the row checkbox sends a second POST with settled: false', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/conversations/triage') {
        return new Response(JSON.stringify({ conversations: [], notFound: [], rejected: [] }), { status: 200 });
      }
      if (url === '/api/conversations') {
        return new Response(JSON.stringify([mockConversation]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderList();

    const checkbox = screen.getByRole('checkbox', { name: /Settle/ });
    fireEvent.click(checkbox);
    await waitFor(() => expect(triageRequestBodies(fetchMock)).toHaveLength(1));

    fireEvent.keyDown(checkbox, { key: 'z', ctrlKey: true });

    await waitFor(() => expect(triageRequestBodies(fetchMock)).toHaveLength(2));
    expect(triageRequestBodies(fetchMock)[1]).toEqual({
      updates: [{ name: 'test-conv', settled: false, snoozedUntil: null }],
    });
  });

  it('keyboard-undo.ac2: Ctrl+Z inside the rename input sends no triage request', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ conversations: [], notFound: [], rejected: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    renderList();

    fireEvent.click(screen.getByTitle('More actions'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });

    fireEvent.keyDown(input, { key: 'z', ctrlKey: true });

    expect(triageRequestBodies(fetchMock)).toHaveLength(0);
  });
});

describe('Multi-select and bulk bar (PAN-4639 WI-10)', () => {
  function selectConv(id: number, name: string) {
    return {
      ...mockConversation,
      id,
      name,
      tmuxSession: `conv-${name}`,
      title: name,
      lastAttachedAt: `2026-10-05T00:0${id}:00.000Z`,
      endedAt: '2026-10-05T09:00:00.000Z',
    };
  }

  function renderThree(onOpenBeside?: (name: string) => void) {
    const client = makeClient();
    client.setQueryData(['conversations'], [selectConv(1, 'a'), selectConv(2, 'b'), selectConv(3, 'c')]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} onOpenBeside={onOpenBeside} />
        </QueryClientProvider>
      </DialogProvider>,
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('bulk-select.ac1: Ctrl-click, Ctrl-click, then Shift-click select all three rows', () => {
    renderThree();
    fireEvent.click(rowByName('a'), { ctrlKey: true });
    fireEvent.click(rowByName('b'), { ctrlKey: true });
    fireEvent.click(rowByName('c'), { shiftKey: true });

    expect(screen.getByText('3 selected')).toBeInTheDocument();
    expect(rowByName('a')).toHaveAttribute('aria-selected', 'true');
    expect(rowByName('b')).toHaveAttribute('aria-selected', 'true');
    expect(rowByName('c')).toHaveAttribute('aria-selected', 'true');
  });

  it('PAN-5343 H-D5: with onOpenBeside, Ctrl-click and Meta-click open beside and select nothing', () => {
    const onOpenBeside = vi.fn();
    renderThree(onOpenBeside);
    fireEvent.click(rowByName('a'), { ctrlKey: true });
    fireEvent.click(rowByName('b'), { metaKey: true });
    expect(onOpenBeside).toHaveBeenNthCalledWith(1, 'a');
    expect(onOpenBeside).toHaveBeenNthCalledWith(2, 'b');
    expect(screen.queryByText(/selected$/)).not.toBeInTheDocument();
    expect(rowByName('a')).not.toHaveAttribute('aria-selected', 'true');
    expect(rowByName('b')).not.toHaveAttribute('aria-selected', 'true');
  });

  it('PAN-5343 H-D5: with onOpenBeside, Shift-click still multi-selects', () => {
    const onOpenBeside = vi.fn();
    renderThree(onOpenBeside);
    fireEvent.click(rowByName('a'), { shiftKey: true });
    fireEvent.click(rowByName('b'), { shiftKey: true });
    expect(onOpenBeside).not.toHaveBeenCalled();
    expect(screen.getByText('2 selected')).toBeInTheDocument();
    expect(screen.getByRole('toolbar', { name: 'Selected conversations' })).toBeInTheDocument();
  });

  it('PAN-5343 H-D5: without onOpenBeside, Ctrl-click still toggles the selection', () => {
    renderThree();
    fireEvent.click(rowByName('a'), { ctrlKey: true });
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    expect(rowByName('a')).toHaveAttribute('aria-selected', 'true');
  });

  it('bulk-select.ac2: clicking the bulk bar Settle sends one request with three updates and closes the bar', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/conversations/triage') {
        return new Response(JSON.stringify({ conversations: [], notFound: [], rejected: [] }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderThree();

    fireEvent.click(rowByName('a'), { ctrlKey: true });
    fireEvent.click(rowByName('b'), { ctrlKey: true });
    fireEvent.click(rowByName('c'), { ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Settle' }));

    await waitFor(() => {
      const calls = fetchMock.mock.calls.filter(([url]: [string]) => url === '/api/conversations/triage');
      expect(calls).toHaveLength(1);
    });
    const [, init] = fetchMock.mock.calls.find(([url]: [string]) => url === '/api/conversations/triage') as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      updates: [
        { name: 'a', settled: true },
        { name: 'b', settled: true },
        { name: 'c', settled: true },
      ],
    });
    expect(screen.queryByText('3 selected')).not.toBeInTheDocument();
  });

  it('bulk-select.ac3: a plain click clears the selection', () => {
    renderThree();
    fireEvent.click(rowByName('a'), { ctrlKey: true });
    fireEvent.click(rowByName('b'), { ctrlKey: true });
    expect(screen.getByText('2 selected')).toBeInTheDocument();

    fireEvent.click(rowByName('c'));
    expect(screen.queryByText(/selected/)).not.toBeInTheDocument();
  });

  it('bulk-select.ac3: Escape clears the selection', () => {
    renderThree();
    fireEvent.click(rowByName('a'), { ctrlKey: true });
    fireEvent.click(rowByName('b'), { ctrlKey: true });
    expect(screen.getByText('2 selected')).toBeInTheDocument();

    fireEvent.keyDown(rowByName('a'), { key: 'Escape' });
    expect(screen.queryByText(/selected/)).not.toBeInTheDocument();
  });
});

describe('ConversationList grouped by project (PAN-5343 H-D3)', () => {
  function projectConv(id: number, name: string, cwd: string, extra: Record<string, unknown> = {}) {
    return {
      ...mockConversation,
      id,
      name,
      cwd,
      tmuxSession: `conv-${name}`,
      title: name,
      lastAttachedAt: `2026-10-05T00:0${id}:00.000Z`,
      endedAt: '2026-10-05T09:00:00.000Z',
      ...extra,
    };
  }

  const groupOf = (conv: { cwd: string }) => {
    if (conv.cwd.startsWith('/p/alpha')) return { key: 'alpha', label: 'alpha' };
    if (conv.cwd.startsWith('/p/beta')) return { key: 'beta', label: 'beta' };
    return { key: '__no-project__', label: 'No project' };
  };

  function renderGrouped(opts?: {
    onOpenProject?: (projectKey: string) => void;
    onSelectConversation?: (name: string | null) => void;
    extra?: unknown[];
  }) {
    const client = makeClient();
    client.setQueryData(['conversations'], [
      ...(opts?.extra ?? []),
      projectConv(1, 'beta-1', '/p/beta'),
      projectConv(2, 'none-1', '/tmp/x'),
      projectConv(3, 'alpha-1', '/p/alpha', { isWorking: true }),
      projectConv(4, 'beta-2', '/p/beta'),
      projectConv(5, 'alpha-2', '/p/alpha'),
      projectConv(6, 'needs', '/p/beta', { pendingInputCount: 1 }),
    ]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList
            selectedConversation={null}
            onSelectConversation={opts?.onSelectConversation ?? (() => {})}
            groupByProject={groupOf}
            onOpenProject={opts?.onOpenProject}
          />
        </QueryClientProvider>
      </DialogProvider>,
    );
  }

  it('renders project headers alpha, beta, No project in that order with working counts', () => {
    renderGrouped();
    const headers = screen.getAllByRole('treeitem').filter((h) => h.hasAttribute('data-project-group'));
    expect(headers.map((h) => h.getAttribute('data-project-group'))).toEqual(['alpha', 'beta', '__no-project__']);
    expect(headers[0]).toHaveTextContent('alpha');
    expect(headers[0]).toHaveTextContent('1 working');
    expect(headers[1]).toHaveTextContent('idle');
    expect(headers[2]).toHaveTextContent('No project');
  });

  it('PAN-8429: with Needs you, project headers and Settled open, every child of the tree with a role is a tree item', () => {
    renderGrouped({
      onOpenProject: vi.fn(),
      extra: [projectConv(7, 'settled-1', '/p/alpha', { settledAt: '2026-09-01T00:00:00.000Z' })],
    });
    const settled = screen.getByRole('button', { name: /Settled · 1/ });
    fireEvent.click(settled);
    expect(rowByName('settled-1')).toBeInTheDocument();
    expect(settled.parentElement).toHaveAttribute('role', 'treeitem');
    expect(settled.parentElement).not.toHaveAttribute('tabindex');

    const tree = screen.getByRole('tree', { name: 'Conversations' });
    expect(tree.querySelector('[data-section="needsYou"]')).toHaveAttribute('role', 'treeitem');
    /** The first element with a role in each branch, as a screen reader finds the children. */
    const owned = (element: Element): string[] => [...element.children].flatMap((child) => {
      const role = child.getAttribute('role') ?? (child.tagName === 'BUTTON' ? 'button' : null);
      return role && role !== 'presentation' ? [role] : owned(child);
    });
    expect(owned(tree).length).toBeGreaterThan(8);
    expect(new Set(owned(tree))).toEqual(new Set(['treeitem']));
  });

  it('renders a needs-you row once, above the first project header, with its project mark', () => {
    renderGrouped();
    const rows = allRowsByName('needs');
    expect(rows).toHaveLength(1);
    const firstHeader = screen.getByTestId('conversation-project-group-alpha');
    expect(firstHeader.compareDocumentPosition(rows[0]!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(rows[0]).toHaveTextContent('BE');
    // Rows under a project header carry no mark of their own.
    expect(rowByName('alpha-1')).not.toHaveTextContent('AL');
  });

  it('Shift-click ranges over the rows in grouped order', () => {
    renderGrouped();
    const rowNames = ['alpha-1', 'alpha-2', 'beta-1', 'beta-2', 'none-1'];
    const inDomOrder = rowNames
      .map((name) => rowByName(name))
      .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
      .map((el) => el.getAttribute('data-conversation-name'));
    const firstAlpha = inDomOrder.find((name) => name!.startsWith('alpha'))!;
    const firstBeta = inDomOrder.find((name) => name!.startsWith('beta'))!;
    const expected = inDomOrder.slice(inDomOrder.indexOf(firstAlpha), inDomOrder.indexOf(firstBeta) + 1);
    expect(expected).toHaveLength(3);

    fireEvent.click(rowByName(firstAlpha), { shiftKey: true });
    fireEvent.click(rowByName(firstBeta), { shiftKey: true });

    expect(screen.getByText(`${expected.length} selected`)).toBeInTheDocument();
    for (const name of rowNames) {
      if (expected.includes(name)) expect(rowByName(name)).toHaveAttribute('aria-selected', 'true');
      else expect(rowByName(name)).not.toHaveAttribute('aria-selected', 'true');
    }
  });

  it('a project header is a button named "Open alpha project" that opens the project', () => {
    const onOpenProject = vi.fn();
    renderGrouped({ onOpenProject });
    fireEvent.click(screen.getByRole('button', { name: 'Open alpha project' }));
    expect(onOpenProject).toHaveBeenCalledOnce();
    expect(onOpenProject).toHaveBeenCalledWith('alpha');
  });

  it('Enter on a focused project header opens the project', async () => {
    const onOpenProject = vi.fn();
    renderGrouped({ onOpenProject });
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Open beta project' }).focus();
    await user.keyboard('{Enter}');
    expect(onOpenProject).toHaveBeenCalledWith('beta');
  });

  it('the No project header has no button and clicking it opens nothing', () => {
    const onOpenProject = vi.fn();
    renderGrouped({ onOpenProject });
    const header = screen.getByTestId('conversation-project-group-__no-project__');
    expect(within(header).queryByRole('button')).toBeNull();
    fireEvent.click(header);
    expect(onOpenProject).not.toHaveBeenCalled();
  });

  it('without onOpenProject the project headers render no button', () => {
    renderGrouped();
    expect(screen.queryByRole('button', { name: /^Open .* project$/ })).toBeNull();
  });

  it('clicking a row under a project header opens the conversation, not the project', () => {
    const onOpenProject = vi.fn();
    const onSelectConversation = vi.fn();
    renderGrouped({ onOpenProject, onSelectConversation });
    fireEvent.click(rowByName('alpha-1'));
    expect(onSelectConversation).toHaveBeenCalledWith('alpha-1');
    expect(onOpenProject).not.toHaveBeenCalled();
  });

  it('a cross-project successor lists under its own project; a same-project successor stays nested (PAN-6990)', () => {
    const client = makeClient();
    client.setQueryData(['conversations'], [
      projectConv(7, 'alpha-root', '/p/alpha'),
      projectConv(8, 'beta-successor', '/p/beta', { parentConversationId: 7, parentConversationName: 'alpha-root' }),
      projectConv(9, 'alpha-successor', '/p/alpha', { parentConversationId: 7 }),
      projectConv(10, 'none-1', '/tmp/y'),
    ]);
    render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationList selectedConversation={null} onSelectConversation={() => {}} groupByProject={groupOf} />
        </QueryClientProvider>
      </DialogProvider>,
    );
    const alphaHeader = screen.getByTestId('conversation-project-group-alpha');
    const betaHeader = screen.getByTestId('conversation-project-group-beta');
    const noProjectHeader = screen.getByTestId('conversation-project-group-__no-project__');
    const alphaSuccessorRow = rowByName('alpha-successor');
    const betaSuccessorRow = rowByName('beta-successor');

    expect(alphaHeader.compareDocumentPosition(alphaSuccessorRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(alphaSuccessorRow.compareDocumentPosition(betaHeader) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(betaHeader.compareDocumentPosition(betaSuccessorRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(betaSuccessorRow.compareDocumentPosition(noProjectHeader) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

// ─── Virtualized rows (PAN-6446) ──────────────────────────────────────────────

describe('conversation.created invalidation debounce (PAN-6485)', () => {
  function conversationInvalidations(spy: ReturnType<typeof vi.spyOn>): number {
    return spy.mock.calls.filter(([filters]) =>
      JSON.stringify((filters as { queryKey?: unknown } | undefined)?.queryKey) === JSON.stringify(['conversations'])).length;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
    useDashboardStore.setState({ conversationsListRevision: 0 } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useDashboardStore.setState({ conversationsListRevision: 0 } as never);
  });

  it('coalesces a burst of conversationsListRevision bumps into one invalidation after 750 ms', async () => {
    const client = renderList();
    const spy = vi.spyOn(client, 'invalidateQueries');

    for (let n = 1; n <= 5; n += 1) {
      act(() => { useDashboardStore.setState({ conversationsListRevision: n } as never); });
      if (n < 5) await vi.advanceTimersByTimeAsync(100);
    }

    await vi.advanceTimersByTimeAsync(749);
    expect(conversationInvalidations(spy)).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(conversationInvalidations(spy)).toBe(1);
  });

  it('clears the pending invalidation on unmount', async () => {
    const client = makeClient();
    const spy = vi.spyOn(client, 'invalidateQueries');
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <ConversationList selectedConversation={null} onSelectConversation={() => {}} />
      </QueryClientProvider>,
    );

    act(() => { useDashboardStore.setState({ conversationsListRevision: 1 } as never); });
    unmount();
    await vi.advanceTimersByTimeAsync(1000);

    expect(conversationInvalidations(spy)).toBe(0);
  });
});

describe('ConversationList virtualized rows (PAN-6446)', () => {
  function manyConversations(count: number, extra: Partial<typeof mockConversation> & { settledAt?: string } = {}) {
    return Array.from({ length: count }, (_, i) => ({
      ...mockConversation,
      id: 1000 + i,
      name: `conv-${i}`,
      tmuxSession: `session-${i}`,
      title: `Conv ${i}`,
      ...extra,
    }));
  }

  function renderMany(conversations: unknown[], scrollParent = false) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(['conversations'], conversations);
    client.setQueryData(['registered-projects'], []);
    const list = (
      <QueryClientProvider client={client}>
        <ConversationList selectedConversation={null} onSelectConversation={() => {}} />
      </QueryClientProvider>
    );
    return render(scrollParent ? <div data-testid="scroll-parent" style={{ overflowY: 'auto', height: 600 }}>{list}</div> : list);
  }

  function renderedTitles(): string[] {
    return screen.queryAllByText(/^Conv \d+$/).map((el) => el.textContent ?? '');
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
    localStorage.removeItem('commandDeck.sections.expanded');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem('commandDeck.sections.expanded');
  });

  it.each([
    ...['detach', 'detach-successors'].flatMap(operation =>
      (operation === 'detach' ? ['inbox', 'settled', 'snoozed', 'needsYou'] : ['inbox']).flatMap(destination =>
        [false, true].map(moveFocus => ({ operation, destination, moveFocus, scope: 'all' as const, nested: false })))),
    ...['settled', 'snoozed'].map(destination => ({ operation: 'detach', destination, moveFocus: false, scope: 'active' as const, nested: false })),
    ...['settled', 'snoozed', 'inbox'].flatMap(destination => [
      { operation: 'detach-successors', destination, moveFocus: false, scope: 'all' as const, nested: true },
      { operation: 'detach-successors', destination, moveFocus: true, scope: 'all' as const, nested: true },
      { operation: 'detach-successors', destination, moveFocus: false, scope: 'active' as const, nested: true },
    ]),
  ])(
    'handles $operation focus in $destination (user moved focus: $moveFocus, scope: $scope, nested: $nested)', async ({ operation, destination, moveFocus, scope, nested }) => {
      const bulk = operation === 'detach-successors';
      const target = nested ? 'nested' : bulk ? 'source' : 'child';
      let conversations = [
        ...manyConversations(100),
        { ...mockConversation, id: 2000, name: 'source', title: 'Source', createdAt: '2023-01-01',
          sessionAlive: !bulk, directSuccessorCount: 1, parentConversationId: null,
          settledAt: nested && destination === 'settled' ? '2026-12-01T00:00:00Z' : null,
          snoozedUntil: nested && destination === 'snoozed' ? '2099-01-01T00:00:00Z' : null },
        { ...mockConversation, id: 2001, name: 'child', title: 'Child', createdAt: '2023-01-02',
          sessionAlive: bulk && !nested, parentConversationId: nested ? 2002 : 2000,
          settledAt: !nested && ['settled', 'needsYou'].includes(destination) ? '2026-12-01T00:00:00Z' : null,
          snoozedUntil: !nested && ['snoozed', 'needsYou'].includes(destination) ? '2099-01-01T00:00:00Z' : null,
          pendingInputCount: nested || destination === 'needsYou' ? 1 : 0 },
        ...(nested ? [{ ...mockConversation, id: 2002, name: 'nested', title: 'Nested',
          createdAt: '2023-01-01', parentConversationId: 2000, directSuccessorCount: 1 }] : []),
      ];
      let completePatch!: () => void;
      const patchReady = new Promise<void>(resolve => { completePatch = resolve; });
      let patchStarted = false;
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/api/dashboard/session')) return new Response(JSON.stringify({ csrfToken: 'test' }));
        if (init?.method === 'PATCH') {
          patchStarted = true;
          await patchReady;
          conversations = conversations.map(c => c.name === 'child' ? { ...c, parentConversationId: null } : c);
          return new Response(JSON.stringify({ success: true, changedNames: ['child'], count: 1 }));
        }
        return new Response(JSON.stringify(url === '/api/conversations' ? conversations : []));
      }));
      const client = makeClient();
      client.setQueryData(['conversations'], conversations);
      render(<QueryClientProvider client={client}>
        <div data-testid="scroll-parent" style={{ overflowY: 'auto', height: 600 }}>
          <ConversationList selectedConversation={target} onSelectConversation={() => {}} scope={scope} />
        </div>
        <textarea aria-label="Composer" />
      </QueryClientProvider>);
      const scroller = screen.getByTestId('scroll-parent');
      // Supply layout and native scroll events that happy-dom does not implement.
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () =>
        parseFloat(document.querySelector<HTMLElement>('[data-component="conversation-list-rows"] > div')!.style.height) });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 600 });
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const top = this.dataset.component === 'conversation-list-rows' ? -scroller.scrollTop : 0;
        return { top, bottom: top + 600, left: 0, right: 300, width: 300, height: 600, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      });
      vi.spyOn(scroller, 'scrollTo').mockImplementation((options: ScrollToOptions | number) => {
        scroller.scrollTop = typeof options === 'number' ? options : options.top ?? 0;
        queueMicrotask(() => fireEvent.scroll(scroller));
      });
      const targetRow = () => document.querySelector<HTMLButtonElement>(`[data-conversation-name="${target}"]`);
      expect(targetRow()).not.toBeNull();
      fireEvent.contextMenu(targetRow()!);
      fireEvent.click(screen.getByRole('menuitem', { name: bulk ? 'Detach all successors' : 'Move to main list', exact: true }));
      await waitFor(() => expect(patchStarted).toBe(true));
      if (moveFocus) screen.getByRole('textbox', { name: 'Composer' }).focus();
      await act(async () => completePatch());
      await waitFor(() => expect(conversations.find(c => c.name === 'child')).toMatchObject({ parentConversationId: null }));
      await waitFor(() => expect(client.getQueryData(['conversations'])).toEqual(conversations));
      await waitFor(() => expect(client.isMutating()).toBe(0));
      if (moveFocus) {
        expect(screen.getByRole('textbox', { name: 'Composer' })).toHaveFocus();
        expect(scroller.scrollTop).toBe(0);
      } else if (scope === 'active' && destination !== 'inbox') {
        expect(targetRow()).toBeNull();
        expect(scroller.scrollTop).toBe(0);
      } else {
        await waitFor(() => {
          // PAN-7110: member rows are estimated at 43 px (was 56), so the far target sits about 3,800 px down.
          if (destination !== 'needsYou') expect(scroller.scrollTop).toBeGreaterThan(3000);
          expect(targetRow()).toHaveFocus();
        });
      }
      if (nested) {
        expect(conversations.find(c => c.name === 'nested')?.parentConversationId).toBe(2000);
        if (!moveFocus && (scope === 'all' || destination === 'inbox')) {
          expect(screen.getByRole('button', { name: 'Hide 1 successor of Source' })).toHaveAttribute('aria-expanded', 'true');
          expect(targetRow()).toHaveFocus();
        }
      }
      const expanded = JSON.parse(localStorage.getItem('commandDeck.sections.expanded') ?? '[]');
      expect(expanded).toEqual(!moveFocus && scope === 'all' && ['settled', 'snoozed'].includes(destination) ? [destination] : []);
      expect(document.querySelectorAll('[data-conversation-name]').length).toBeLessThan(40);
      expect(client.getQueryData(['conversations'])).toEqual(conversations);
      client.clear();
    });

  it('mounts fewer than 40 rows for 300 conversations', () => {
    renderMany(manyConversations(300));
    const titles = renderedTitles();
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.length).toBeLessThan(40);
  });

  it('removes a section\'s rows when its header collapses', () => {
    localStorage.setItem('commandDeck.sections.expanded', JSON.stringify(['settled']));
    renderMany(manyConversations(5, { settledAt: '2026-12-01T00:00:00Z' }));
    expect(renderedTitles()).toHaveLength(5);

    fireEvent.click(screen.getByRole('button', { name: /Settled/ }));

    expect(renderedTitles()).toHaveLength(0);
  });

  it('moves the window when the ancestor that holds the list scrolls', () => {
    renderMany(manyConversations(300), true);
    expect(renderedTitles()).toContain('Conv 0');

    // The list's top has scrolled 5,000 px above the scroll parent's top.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this.getAttribute('data-component') === 'conversation-list-rows' ? -5000 : 0;
      return { top, bottom: top + 600, left: 0, right: 300, width: 300, height: 600, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
    act(() => {
      fireEvent.scroll(screen.getByTestId('scroll-parent'));
    });

    const titles = renderedTitles();
    expect(titles).not.toContain('Conv 0');
    expect(titles.some((title) => {
      const n = Number(title.replace('Conv ', ''));
      // PAN-7110: 5,000 px at the 43 px member estimate (was 56) is about row 116.
      return n >= 100 && n <= 125;
    })).toBe(true);
    expect(titles.length).toBeLessThan(40);
  });
});

describe('ConversationList as a pane of the left column (PAN-7480 WI-3)', () => {
  function Pane({ favorites = false, onFavoritesChange = () => {} }: { favorites?: boolean; onFavoritesChange?: (next: boolean) => void }) {
    const rowsRef = useRef<HTMLDivElement>(null);
    return (
      <ConversationList
        selectedConversation={null}
        onSelectConversation={() => {}}
        favorites={favorites}
        onFavoritesChange={onFavoritesChange}
        controlsEnd={<button type="button">More</button>}
        rowsRef={rowsRef}
      />
    );
  }

  function renderPane(rows: Array<typeof mockConversation> | undefined, props: Parameters<typeof Pane>[0] = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    if (rows) client.setQueryData(['conversations'], rows);
    client.setQueryData(['registered-projects'], []);
    render(<DialogProvider><QueryClientProvider client={client}><Pane {...props} /></QueryClientProvider></DialogProvider>);
    return client;
  }

  it('leaves the Favorites choice to its caller and writes no key of its own', () => {
    const onFavoritesChange = vi.fn();
    localStorage.removeItem('mc-conv-tab');
    renderPane([{ ...mockConversation, name: 'one', title: 'one' }], { favorites: true, onFavoritesChange });
    expect(queryRowByName('one')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(onFavoritesChange).toHaveBeenCalledWith(false);
    expect(localStorage.getItem('mc-conv-tab')).toBeNull();
  });

  it('scrolls the rows in the element it was given, which is there before they are', async () => {
    let answer: (rows: Response) => void = () => {};
    vi.stubGlobal('fetch', vi.fn((url: string) => (String(url).startsWith('/api/conversations')
      ? new Promise<Response>((resolve) => { answer = resolve; }) : Promise.resolve(Response.json([])))));
    try {
      renderPane(undefined);
      const scroller = screen.getByTestId('left-column-conversations');
      await act(async () => { answer(Response.json([{ ...mockConversation, name: 'one', title: 'one' }])); });
      await waitFor(() => expect(rowByName('one')).toBeInTheDocument());
      expect(screen.getByTestId('left-column-conversations')).toBe(scroller);
      expect(scroller).toContainElement(rowByName('one'));
      expect(scroller).not.toContainElement(screen.getByRole('button', { name: 'More' }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
