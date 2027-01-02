import { act, createEvent, fireEvent, render as testingRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../lib/store';
import { registerDrawerHost } from '../lib/openIssue';
import { useNewConversationDialogStore } from './newConversation/newConversationDialogStore';
import { installStrictFetchMock } from '../test-utils/strictFetchMock';
import type { Agent, Issue } from '../types';
import { PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, PALETTE_CONVERSATIONS_ORIGIN_KEY } from './CommandPalette';
import { CommandPalette } from '../test-utils/paletteUnderTest';
import { formatHitDate } from './palette-conversation-hits';
import { DeckNavigationProvider } from './frame/deck/deckNavigation';
import { useActiveDock } from './dock/activeDock';

// PAN-5289: the Files scope asks the explorer RPC; stubbed here, never reached without a mounted dock.
const explorerRpc = vi.hoisted(() => ({ searchFiles: vi.fn() }));
vi.mock('./explorer/explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./explorer/explorer-rpc')>()),
  searchFiles: explorerRpc.searchFiles,
}));

/**
 * PAN-4651: the palette also asks `/api/fleet/search`; these tests run with no linked machines. PAN-8030: the opener of
 * an issue's folder reads the projects and the conversations to find the project of the issue; here there are none.
 */
const installPaletteFetchMock: typeof installStrictFetchMock = (handler) => installStrictFetchMock((request) => {
  if (request.method === 'GET' && request.url.startsWith('/api/fleet/search')) return Response.json({ machines: [] });
  const answer = handler(request);
  if (answer || request.method !== 'GET') return answer;
  if (request.url === '/api/home-view') return Response.json({ view: 'everything', choice: null, answered: true, offerSimple: false });
  if (request.url === '/api/trial') return Response.json({ kind: 'unavailable' });
  if (request.url.startsWith('/api/session-trees?')) return Response.json({});
  if (request.url.startsWith('/api/issues?') || request.url.startsWith('/api/issues/resource-allocated?')) return Response.json([]);
  return request.url === '/api/registered-projects' || request.url.startsWith('/api/conversations') ? Response.json([]) : undefined;
});

function issue(overrides: Partial<Issue>): Issue {
  return {
    id: overrides.identifier ?? 'PAN-0',
    identifier: overrides.identifier ?? 'PAN-0',
    title: overrides.title ?? 'Issue title',
    status: overrides.status ?? 'Todo',
    priority: overrides.priority ?? 3,
    labels: overrides.labels ?? [],
    url: `https://example.com/${overrides.identifier ?? 'PAN-0'}`,
    createdAt: '2026-05-18T00:00:00.000Z',
    updatedAt: '2026-05-18T00:00:00.000Z',
    ...overrides,
  };
}

function agent(overrides: Partial<Agent>): Agent {
  return {
    id: overrides.id ?? 'agent-pan-42',
    issueId: overrides.issueId ?? 'PAN-42',
    role: 'work',
    status: 'running',
    model: 'opus',
    runtime: 'claude-code',
    startedAt: '2026-05-18T00:00:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  };
}

function render(ui: Parameters<typeof testingRender>[0]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  return testingRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function renderCommandPalette() {
  return render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} />);
}

function renderPalette() {
  const onClose = vi.fn();
  const onNavigate = vi.fn();
  render(<CommandPalette isOpen onClose={onClose} onNavigate={onNavigate} />);
  return { onClose, onNavigate };
}

function selectPaletteResult(result: HTMLElement) {
  fireEvent.click(result);
  act(() => {
    vi.advanceTimersByTime(50);
  });
}

// Cmdk renders each row with `data-value` = the item's stable id. Using it
// avoids the accessible-name flakiness introduced by the <Highlighted>
// component, which splits text across multiple spans.
function getOptionByValue(value: string): HTMLElement {
  const el = document.querySelector(`[role="option"][data-value="${value}"]`);
  if (!el) throw new Error(`No palette option with data-value="${value}"`);
  return el as HTMLElement;
}

let fetchControl: ReturnType<typeof installStrictFetchMock>;

beforeEach(() => {
  localStorage.removeItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY);
  localStorage.removeItem(PALETTE_CONVERSATIONS_ORIGIN_KEY);
  fetchControl = installPaletteFetchMock(({ method, url }) => {
    if (method === 'GET' && url === '/api/palette/commands') {
      return Response.json({ commands: [] });
    }
    if (method === 'GET' && url === '/api/workspace-registry') {
      return Response.json({ workspaces: [] });
    }
    if (method === 'GET' && url.startsWith('/api/palette/search')) {
      return Response.json({ observations: [], conversations: [], memory: [], summaries: [] });
    }
    return undefined;
  });
});

afterEach(async () => {
  await fetchControl.assertNoUnexpectedRequests();
  vi.unstubAllGlobals();
});

describe('CommandPalette issue results', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/');
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [issue({ identifier: 'PAN-42', title: 'Alpha command issue' })],
      agentsById: {
        'agent-pan-42': agent({
          id: 'agent-pan-42',
          issueId: 'PAN-42',
          git: { branch: 'feature/pan-42-command', uncommittedFiles: 0, latestCommit: 'init' },
        }),
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps Gather PRs visible beside a known key when several issues match', async () => {
    useDashboardStore.setState({
      issuesRaw: [issue({ identifier: 'PAN-42' }), ...[1, 2, 3].map(n => issue({ identifier: 'PAN-' + n, title: 'See PAN-42' }))],
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderCommandPalette();
    fireEvent.change(screen.getByLabelText('Search Overdeck'), { target: { value: 'PAN-42' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    const issues = document.querySelector('[data-result-group="Issues"]')!;
    expect(issues.querySelectorAll('[cmdk-item]')).toHaveLength(3);
    expect(issues.querySelector('[cmdk-item]')).toHaveAttribute('data-value', 'issue-PAN-42');
    expect(getOptionByValue('gather-prs')).toHaveTextContent('Gather PRs from other projects for PAN-42');
  });

  it('hides running agents and Gather PRs while filtering issues', async () => {
    renderCommandPalette();
    fireEvent.click(screen.getByRole('button', { name: 'Issues' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(screen.getByText('Running Agents')).toBeVisible();
    expect(getOptionByValue('gather-prs')).toBeVisible();
    fireEvent.change(screen.getByLabelText('Issue state'), { target: { value: 'closed' } });
    expect(screen.getByText('No issues match these filters.')).toBeVisible();
    expect(screen.queryByText('Running Agents')).toBeNull();
    expect(document.querySelector('[data-value="gather-prs"]')).toBeNull();
    fireEvent.change(screen.getByLabelText('Issue state'), { target: { value: 'all' } });
    expect(screen.getByText('Running Agents')).toBeVisible();
    expect(getOptionByValue('gather-prs')).toBeVisible();
  });

  it('opens the drawer from an issue ID search result', () => {
    renderCommandPalette();

    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'PAN-42' } });
    selectPaletteResult(screen.getAllByText('PAN-42')[0]);

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-42', tab: 'conversation', tabSource: 'pending' });
    expect(window.location.search).toBe('?issue=PAN-42');
  });

  it('leaves a Ctrl click on an issue to the browser and stays open; Enter and a plain click open the drawer and close it (PAN-8072)', () => {
    const { onClose } = renderPalette();
    const field = screen.getByPlaceholderText('Search Overdeck');
    fireEvent.change(field, { target: { value: 'Alpha command' } });
    const option = getOptionByValue('issue-PAN-42');
    const links = within(option).getAllByRole('link');
    for (const link of links) {
      expect(link).toHaveAttribute('href', '/issues/PAN-42');
      expect(link).toHaveAttribute('tabindex', '-1');
      const ctrl = createEvent.click(link, { ctrlKey: true });
      fireEvent(link, ctrl);
      expect(ctrl.defaultPrevented).toBe(false);
    }
    act(() => { vi.advanceTimersByTime(50); });
    expect(onClose).not.toHaveBeenCalled();
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();

    selectPaletteResult(links[0]!);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-42');

    act(() => useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } }));
    fireEvent.keyDown(field, { key: 'Enter' });
    act(() => { vi.advanceTimersByTime(50); });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-42');
  });

  it('opens the drawer from a branch search result for the owning issue', () => {
    renderCommandPalette();

    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'feature/pan-42-command' } });
    selectPaletteResult(getOptionByValue('issue-PAN-42'));

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-42', tab: 'conversation', tabSource: 'pending' });
    expect(window.location.search).toBe('?issue=PAN-42');
  });

  it('opens the drawer from a title fragment search result', () => {
    renderCommandPalette();

    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'Alpha command' } });
    selectPaletteResult(getOptionByValue('issue-PAN-42'));

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-42', tab: 'conversation', tabSource: 'pending' });
    expect(window.location.search).toBe('?issue=PAN-42');
  });
});

describe('CommandPalette conversation results', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useDashboardStore.setState({ issuesRaw: [], agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') {
        return Response.json({ commands: [] });
      }
      if (method === 'GET' && url === '/api/workspace-registry') {
        return Response.json({ workspaces: [] });
      }
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({
          observations: [],
          conversations: [{
            sessionId: 'session-a',
            conversationId: 'session-a',
            projectId: '-home-eltmon-Projects-overdeck-workspaces-feature-pan-1896',
            projectKey: 'overdeck',
            title: null,
            archived: false,
            matchTier: 'text',
            hitCount: 1,
            role: 'assistant',
            ts: '2026-06-02T01:00:00.000Z',
            byteOffset: 42,
            displayContent: 'semantic transcript hit',
            excerpt: 'before ⦇needle⦈ after',
            excerptSegments: [
              { text: 'before ', match: false },
              { text: 'needle', match: true },
              { text: ' after', match: false },
            ],
            rank: 1,
          }],
          memory: [{
            kind: 'memory',
            id: 'mem-a',
            projectId: 'overdeck',
            workspaceId: '',
            issueId: '',
            timestamp: '2026-06-02T01:00:00.000Z',
            displayContent: 'memory hit',
            excerpt: 'memory excerpt',
            excerptSegments: [{ kind: 'text', value: 'memory excerpt' }],
            tags: [],
            docType: 'memory',
            rank: 1,
          }],
          summaries: [],
        });
      }
      return undefined;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('renders conversations above memory with excerpt highlights', async () => {
    renderCommandPalette();

    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'needle' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });

    const groupHeading = (name: string) => screen.getByRole('heading', { name });
    const conversationsHeading = groupHeading('Conversations');
    expect(screen.getByText('semantic transcript hit')).toBeInTheDocument();
    expect(screen.getByText('needle')).toBeInTheDocument();
    expect(screen.getByText('overdeck · feature-pan-1896')).toBeInTheDocument();
    expect(screen.getByText('PAN-1896')).toBeInTheDocument();
    expect(screen.getByText('Claude session session-')).toBeInTheDocument();

    const memoryHeading = groupHeading('Memory');
    expect(conversationsHeading.compareDocumentPosition(memoryHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders a title-labelled row using its title text (PAN-4358)', async () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({
          observations: [],
          conversations: [{
            sessionId: 'title-only-conv',
            conversationId: 'title-only-conv',
            projectId: '',
            projectKey: null,
            title: 'Personal portfolio deployment to GitHub',
            archived: false,
            matchTier: 'title',
            hitCount: 0,
            role: '',
            ts: '2026-06-02T01:00:00.000Z',
            byteOffset: null,
            displayContent: 'Personal portfolio deployment to GitHub',
            excerpt: '',
            excerptSegments: [],
            rank: 1,
          }],
          memory: [],
          summaries: [],
        });
      }
      return undefined;
    });

    renderCommandPalette();
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'portfolio' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });

    expect(getOptionByValue('conv-title-only-conv-title')).toHaveTextContent('Personal portfolio deployment to GitHub');
  });

  it('opens a selected conversation hit with its byte offset', async () => {
    const onOpenConversationHit = vi.fn();
    render(
      <CommandPalette
        isOpen
        onClose={vi.fn()}
        onNavigate={vi.fn()}
        onOpenConversationHit={onOpenConversationHit}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'needle' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    fireEvent.click(getOptionByValue('conv-session-a-42'));
    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(onOpenConversationHit).toHaveBeenCalledWith({
      sessionId: 'session-a',
      conversationId: 'session-a',
      projectId: '-home-eltmon-Projects-overdeck-workspaces-feature-pan-1896',
      projectKey: 'overdeck',
      byteOffset: 42,
      label: 'semantic transcript hit',
      sourceLabel: 'Claude session session-',
      subagentId: null,
      unregisteredSession: { harness: 'claude-code' },
    });
    expect(getOptionByValue('conv-session-a-42').querySelector('svg.lucide-message-circle')).not.toBeNull();
  });

  it('opens a subagent hit with its parent conversation and bare subagent id (PAN-3982)', async () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({
          observations: [],
          conversations: [{
            sessionId: 'agent-deadbeef01',
            conversationId: 'parent-conv',
            parentSessionId: '3f2b1a4c-5d6e-4f70-8a91-b2c3d4e5f607',
            subagentId: 'deadbeef01',
            projectId: '-home-eltmon-Projects-overdeck',
            projectKey: 'overdeck',
            title: null,
            archived: false,
            matchTier: 'text',
            hitCount: 1,
            role: 'assistant',
            ts: '2026-06-02T01:00:00.000Z',
            byteOffset: 7,
            displayContent: 'subagent transcript hit',
            excerpt: 'subagent ⦇needle⦈',
            excerptSegments: [{ text: 'subagent ', match: false }, { text: 'needle', match: true }],
            rank: 1,
          }],
          memory: [],
          summaries: [],
        });
      }
      return undefined;
    });
    const onOpenConversationHit = vi.fn();
    render(
      <CommandPalette
        isOpen
        onClose={vi.fn()}
        onNavigate={vi.fn()}
        onOpenConversationHit={onOpenConversationHit}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'needle' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    const option = getOptionByValue('conv-agent-deadbeef01-7');
    expect(option.querySelector('svg.lucide-messages-square')).not.toBeNull();
    expect(option.querySelector('svg.lucide-message-circle')).toBeNull();
    fireEvent.click(option);
    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(onOpenConversationHit).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'agent-deadbeef01',
      conversationId: 'parent-conv',
      byteOffset: 7,
      subagentId: 'deadbeef01',
      sourceLabel: 'Subagent of Conversation parent-conv',
    }));
  });
});

describe('CommandPalette conversation controls (PAN-3704)', () => {
  const conversation = (
    id: string,
    rank: number,
    ts: string | null,
    matchTier: 'title' | 'text' | 'path' = 'text',
    lastMatchAt?: string | null,
  ) => ({
    sessionId: id,
    conversationId: id,
    projectId: 'overdeck',
    projectKey: 'overdeck',
    title: null,
    archived: false,
    matchTier,
    hitCount: 1,
    role: 'assistant',
    ts,
    ...(lastMatchAt !== undefined ? { lastMatchAt } : {}),
    byteOffset: rank,
    displayContent: id,
    excerpt: id,
    excerptSegments: [{ text: id, match: true }],
    rank,
  });

  const installConversationResults = (conversations: ReturnType<typeof conversation>[]) => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({ observations: [], conversations, memory: [], summaries: [] });
      }
      return undefined;
    });
  };

  const search = async () => {
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'conversation' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
  };

  const optionLabels = () => Array.from(document.querySelectorAll('[role="option"][data-value^="conv-"]'))
    .map((option) => option.getAttribute('data-value'));

  beforeEach(() => {
    vi.useFakeTimers();
    useDashboardStore.setState({ issuesRaw: [], agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders conversation hits in server rank order for both Newest first and Best match (PAN-2649)', async () => {
    installConversationResults([
      conversation('newest-path', 3, '2026-03-01T00:00:00Z', 'path', '2026-11-24T00:00:00Z'),
      conversation('undated-text', 1, null),
      conversation('older-title', 2, '2026-01-01T00:00:00Z', 'title'),
    ]);
    localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, 'true');
    renderCommandPalette();
    await search();
    const byRank = ['conv-undated-text-1', 'conv-older-title-2', 'conv-newest-path-3'];
    expect(optionLabels()).toEqual(byRank);
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    const sort = screen.getByLabelText('Sort by');
    expect(sort).toHaveValue('recent');
    fireEvent.change(sort, { target: { value: 'match' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(optionLabels()).toEqual(byRank);
  });

  it('shows each tool name on registered conversations and opens the matching message', async () => {
    const tools = [
      ['claude-code', 'Claude Code'], ['codex', 'Codex'], ['pi', 'Pi'], ['ohmypi', 'Oh My Pi'],
      ['acp', 'ACP'], ['opencode', 'OpenCode'], ['kimi-code', 'Kimi Code'], ['grok', 'Grok Build'],
      ['antigravity', 'Antigravity'], ['muse', 'Muse Code'], ['prime-agent', 'Prime Agent'],
    ] as const;
    installConversationResults(tools.map(([harness], i) => ({
      ...conversation('s' + i, i, null), harness, conversationId: 'thread-' + i,
    })));
    const open = vi.fn();
    render(<CommandPalette isOpen initialScope="conversations" onClose={vi.fn()} onNavigate={vi.fn()} onOpenConversationHit={open} />);
    await search();
    tools.forEach(([, label], i) => expect(getOptionByValue('conv-s' + i + '-' + i)).toHaveTextContent(label));
    selectPaletteResult(getOptionByValue('conv-s6-6'));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'thread-6', sessionId: 's6', byteOffset: 6 }));
    expect(open.mock.calls[0]![0]).not.toHaveProperty('unregisteredSession');
  });

  it('names an unregistered tool session once and keeps its read-only target', async () => {
    const session = { ...conversation('rollout-12345678', 8, null), harness: 'codex' };
    installConversationResults([session]);
    const open = vi.fn();
    render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} onOpenConversationHit={open} />);
    await search();
    const row = getOptionByValue('conv-rollout-12345678-8');
    expect(row).toHaveTextContent('Codex session 12345678');
    expect(row.textContent?.match(/Codex/g)).toHaveLength(1);
    selectPaletteResult(row);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ unregisteredSession: { harness: 'codex' }, byteOffset: 8 }));
  });

  it('ranks a title match above a newer text match in best-match order (PAN-4358 D14)', async () => {
    installConversationResults([
      conversation('newer-text', 2, '2026-03-01T00:00:00Z', 'text'),
      conversation('older-title', 1, '2026-01-01T00:00:00Z', 'title'),
    ]);
    renderCommandPalette();
    await search();
    expect(optionLabels()).toEqual(['conv-older-title-1', 'conv-newer-text-2']);
  });

  it('restores rank order and persists false when toggled off', async () => {
    installConversationResults([
      conversation('older', 1, '2026-01-01T00:00:00Z'),
      conversation('newer', 2, '2026-02-01T00:00:00Z'),
    ]);
    localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, 'true');
    renderCommandPalette();
    await search();
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'match' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(optionLabels()).toEqual(['conv-older-1', 'conv-newer-2']);
    expect(localStorage.getItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY)).toBe('false');
  });

  it('honors a stored false preference on mount', async () => {
    localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, 'false');
    installConversationResults([
      conversation('older', 1, '2026-01-01T00:00:00Z'),
      conversation('newer', 2, '2026-02-01T00:00:00Z'),
    ]);
    renderCommandPalette();
    await search();
    expect(optionLabels()).toEqual(['conv-older-1', 'conv-newer-2']);
  });

  it('preserves server rank even for missing and equal dates', async () => {
    installConversationResults([
      conversation('equal-high-rank', 3, '2026-02-01T00:00:00Z'),
      conversation('missing', 1, null),
      conversation('equal-low-rank', 2, '2026-02-01T00:00:00Z'),
    ]);
    localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, 'true');
    renderCommandPalette();
    await search();
    expect(optionLabels()).toEqual(['conv-missing-1', 'conv-equal-low-rank-2', 'conv-equal-high-rank-3']);
  });

  it('keeps the server’s top three in All when Name is saved for Conversations', async () => {
    localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, 'name');
    installConversationResults(['Zulu', 'Delta', 'Golf', 'Alpha'].map((name, i) => conversation(name, i, null)));
    renderCommandPalette();
    await search();
    expect(optionLabels()).toEqual(['conv-Zulu-0', 'conv-Delta-1', 'conv-Golf-2']);
    fireEvent.click(screen.getByRole('button', { name: 'View 4 matches' }));
    expect(optionLabels()[0]).toBe('conv-Alpha-3');
  });

  it('sorts by name, remembers the choice and does not run the selection on Enter in a control', async () => {
    installConversationResults([conversation('Zulu', 1, null), conversation('Alpha', 2, null)]);
    const { onClose } = renderPalette();
    await search();
    expect(screen.queryByLabelText('Sort by')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    const sort = screen.getByLabelText('Sort by');
    expect(sort).toHaveValue('match');
    fireEvent.keyDown(sort, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.change(sort, { target: { value: 'name' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(optionLabels()).toEqual(['conv-Alpha-2', 'conv-Zulu-1']);
    expect(getOptionByValue('conv-Alpha-2')).toHaveAttribute('aria-selected', 'true');
    expect(localStorage.getItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY)).toBe('name');
  });

  it('keeps the selected issue when a conversation arrives above it', async () => {
    useDashboardStore.setState({ issuesRaw: [issue({ identifier: 'ABC-42', title: 'Seaside survey' })] });
    installConversationResults([conversation('Seaside plan', 1, null)]);
    renderCommandPalette();
    const input = screen.getByLabelText('Search Overdeck');
    fireEvent.change(input, { target: { value: 'seaside' } });
    expect(getOptionByValue('issue-ABC-42')).toHaveAttribute('aria-selected', 'true');
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(document.querySelector('[cmdk-item]')).toHaveAttribute('data-value', 'conv-Seaside plan-1');
    expect(getOptionByValue('issue-ABC-42')).toHaveAttribute('aria-selected', 'true');
  });

  it.each([20, 60])('sorts up to 50 of %i matches before paging and selects the first new name on Enter', async total => {
    const limits: number[] = [];
    fetchControl = installPaletteFetchMock(({ url }) => {
      if (url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (url === '/api/palette/commands') return Response.json({ commands: [] });
      if (!url.startsWith('/api/palette/search')) return undefined;
      const limit = Number(new URL(url, location.href).searchParams.get('limit'));
      limits.push(limit);
      return Response.json({
        conversations: Array.from({ length: Math.min(limit, total) }, (_, i) =>
          conversation(i === 19 ? 'Alpha' : 'Title-' + (total - i), i, null)),
        conversationsTotal: total, conversationsHasMore: total > limit,
      });
    });
    const open = vi.fn();
    render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} onOpenConversationHit={open} />);
    await search();
    const input = screen.getByLabelText('Search Overdeck');
    const list = screen.getByRole('listbox');
    const selected = () => document.querySelector('[cmdk-item][aria-selected=true]')?.getAttribute('data-value');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.click(screen.getByText('View ' + total + ' matches'));
    expect(selected()).toBe(optionLabels()[0]);
    list.scrollTop = 600;
    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'name' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(optionLabels()).toHaveLength(15);
    expect(optionLabels()[0]).toBe('conv-Alpha-19');
    expect(selected()).toBe('conv-Alpha-19');
    expect(list.scrollTop).toBe(0);
    expect(!!screen.queryByText(/Only the first 50 matches are sorted by name/)).toBe(total > 50);
    fireEvent.keyDown(input, { key: 'End' });
    expect(selected()).toBe('more-conversations');
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(limits).toEqual([15, 50]);
    expect(optionLabels()).toHaveLength(Math.min(total, 50));
    expect(selected()).toBe(optionLabels()[15]);
    fireEvent.keyDown(input, { key: 'Enter' });
    act(() => { vi.advanceTimersByTime(50); });
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ byteOffset: Number(optionLabels()[15]!.split('-').pop()) }));
  });

  it('warns about partial Name sorting when the capped total equals the number returned', async () => {
    fetchControl = installPaletteFetchMock(({ url }) => {
      if (url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (url === '/api/palette/commands') return Response.json({ commands: [] });
      if (!url.startsWith('/api/palette/search')) return undefined;
      return Response.json({
        conversations: Array.from({ length: 50 }, (_, i) => conversation('row-' + (50 - i), i, null)),
        conversationsTotal: 50, conversationsHasMore: false, conversationsTotalCapped: true,
      });
    });
    localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, 'name');
    render(<CommandPalette isOpen initialScope="conversations" onClose={vi.fn()} onNavigate={vi.fn()} />);
    await search();
    expect(lastSearchUrl()).toContain('limit=50');
    expect(optionLabels()).toHaveLength(15);
    expect(optionLabels()[0]).toBe('conv-row-1-49');
    expect(screen.getByText(/Only the first 50 matches are sorted by name/)).toBeVisible();
    fireEvent.click(screen.getByText('Show more conversations'));
    expect(optionLabels()).toHaveLength(50);
    expect(screen.getByText(/Only the first 50 matches are sorted by name/)).toBeVisible();
    expect(screen.queryByText('Show more conversations')).toBeNull();
  });

  it('opens with creation actions and recent conversations in last activity order', async () => {
    fetchControl = installPaletteFetchMock(({ url }) => {
      if (url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (url === '/api/palette/commands') return Response.json({ commands: [] });
      if (url === '/api/conversations') return Response.json([
        { name: 'one', title: 'Yesterday', createdAt: '2026-01-01' },
        { name: 'two', title: 'Today', lastActivityAt: '2026-01-02', projectKey: 'Atlas', harness: 'kimi-code' },
      ]);
      return undefined;
    });
    const open = vi.fn();
    render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} onNewWorkspace={vi.fn()} onOpenConversationHit={open} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(Array.from(document.querySelectorAll('[cmdk-item]'), el => el.getAttribute('data-value'))).toEqual([
      'new-conversation-with-options', 'new-issue', 'new-workspace', 'recent-two', 'recent-one',
    ]);
    expect(getOptionByValue('recent-two')).toHaveTextContent('Kimi Code');
    selectPaletteResult(screen.getByText('Today'));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'two', projectKey: 'Atlas', byteOffset: null }));
  });

  it.each([40, 60])('expands 15 of %i matches in place, caps the list and resets on edit', async total => {
    fetchControl = installPaletteFetchMock(({ url }) => {
      if (url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (url === '/api/palette/commands') return Response.json({ commands: [] });
      if (!url.startsWith('/api/palette/search')) return undefined;
      const limit = Number(new URL(url, location.href).searchParams.get('limit'));
      return Response.json({
        conversations: Array.from({ length: Math.min(limit, total) }, (_, i) => conversation('hit-' + i, i, null)),
        conversationsTotal: total, conversationsHasMore: total > limit,
        conversationCoverage: { text: 'Some transcripts are still being indexed.' },
      });
    });
    const { onClose } = renderPalette();
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    await search();
    expect(screen.getByTestId('palette-coverage-notice')).toHaveTextContent('Some transcripts are still being indexed.');
    expect(optionLabels()).toHaveLength(15);
    fireEvent.click(screen.getByText(total === 40 ? 'Show 25 more conversations' : 'Show 35 more conversations'));
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(onClose).not.toHaveBeenCalled();
    expect(lastSearchUrl()).toContain('limit=50');
    expect(optionLabels()).toHaveLength(Math.min(total, 50));
    expect(getOptionByValue('conv-hit-15-15')).toHaveAttribute('aria-selected', 'true');
    expect(!!screen.queryByText(/Narrow your search/)).toBe(total > 50);
    fireEvent.change(screen.getByLabelText('Search Overdeck'), { target: { value: 'edited' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(lastSearchUrl()).toContain('limit=15');
  });

  it.each([20, 50])('uses the expanded limit for an older server returning %i hits without totals', async total => {
    fetchControl = installPaletteFetchMock(({ url }) => {
      if (url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (url === '/api/palette/commands') return Response.json({ commands: [] });
      if (!url.startsWith('/api/palette/search')) return undefined;
      const count = url.includes('limit=50') ? total : 15;
      return Response.json({ conversations: Array.from({ length: count }, (_, i) => conversation('old-' + i, i, null)) });
    });
    render(<CommandPalette isOpen initialScope="conversations" onClose={vi.fn()} onNavigate={vi.fn()} />);
    await search();
    fireEvent.click(screen.getByText('Show more conversations'));
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(optionLabels()).toHaveLength(total);
    expect(!!screen.queryByText(/Narrow your search/)).toBe(total === 50);
  });

  it('shows the error when returning from Issues after expanding the conversation list', async () => {
    let searches = 0;
    fetchControl = installPaletteFetchMock(({ url }) => {
      if (url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (url === '/api/palette/commands') return Response.json({ commands: [] });
      if (!url.startsWith('/api/palette/search')) return undefined;
      if (++searches === 3) return new Response(null, { status: 503 });
      const length = url.includes('limit=50') ? 40 : 15;
      return Response.json({
        conversations: Array.from({ length }, (_, i) => conversation('hit-' + i, i, null)),
        conversationsTotal: 40, conversationsHasMore: length < 40,
      });
    });
    render(<CommandPalette isOpen initialScope="conversations" onClose={vi.fn()} onNavigate={vi.fn()} />);
    await search();
    fireEvent.click(screen.getByText('Show 25 more conversations'));
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(optionLabels()).toHaveLength(40);
    fireEvent.click(screen.getByRole('button', { name: 'Issues' }));
    expect(optionLabels()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(searches).toBe(3);
    expect(optionLabels()).toHaveLength(0);
    expect(screen.getByText('Search unavailable (HTTP 503): sign in again / try again')).toBeVisible();
  });

  it('keeps the first 15 hits and their message offsets when an older server fails on expansion', async () => {
    const requests: string[] = [];
    fetchControl = installPaletteFetchMock(({ url }) => {
      if (url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (url === '/api/palette/commands') return Response.json({ commands: [] });
      if (!url.startsWith('/api/palette/search')) return undefined;
      requests.push(url);
      if (url.includes('limit=50')) return new Response(null, { status: 503 });
      return Response.json({ conversations: Array.from({ length: 15 }, (_, i) => conversation('old-' + i, i, null)) });
    });
    const open = vi.fn();
    render(<CommandPalette isOpen initialScope="conversations" onOpenConversationHit={open} onClose={vi.fn()} onNavigate={vi.fn()} />);
    await search();
    fireEvent.click(screen.getByText('Show more conversations'));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(requests).toHaveLength(2);
    expect(screen.getByText(/Search unavailable/)).toBeVisible();
    expect(optionLabels()).toHaveLength(15);
    expect(getOptionByValue('more-conversations')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(screen.getByLabelText('Search Overdeck'), { key: 'Enter' });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain('limit=50');
    expect(getOptionByValue('more-conversations')).toHaveAttribute('aria-selected', 'true');
    expect(open).not.toHaveBeenCalled();
    selectPaletteResult(getOptionByValue('conv-old-7-7'));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'old-7', byteOffset: 7 }));
  });

  it('sends sort=recent for saved newest first (PAN-5677)', async () => {
    installConversationResults([conversation('only', 1, '2026-01-01T00:00:00Z')]);
    localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, 'true');
    renderCommandPalette();
    await search();
    const searchCalls = fetchControl.fetchMock.mock.calls.filter((call) => String(call[0]).startsWith('/api/palette/search'));
    expect(searchCalls.length).toBeGreaterThan(0);
    expect(String(searchCalls.at(-1)?.[0])).toContain('sort=recent');
  });

  it('choosing Best match sends a new request with sort=relevance (PAN-5677)', async () => {
    installConversationResults([conversation('only', 1, '2026-01-01T00:00:00Z')]);
    localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, 'true');
    renderCommandPalette();
    await search();
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'match' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    const searchCalls = fetchControl.fetchMock.mock.calls.filter((call) => String(call[0]).startsWith('/api/palette/search'));
    expect(String(searchCalls.at(-1)?.[0])).toContain('sort=relevance');
  });

  it('shows the last matching date even when it disagrees with ts (PAN-5677)', async () => {
    installConversationResults([
      conversation('stale-ts-but-recent-match', 1, '2026-01-01T00:00:00Z', 'text', '2026-11-24T00:00:00Z'),
      conversation('fresh-ts-but-old-match', 2, '2026-10-01T00:00:00Z', 'text', '2026-02-01T00:00:00Z'),
    ]);
    localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, 'true');
    renderCommandPalette();
    await search();
    expect(optionLabels()).toEqual(['conv-stale-ts-but-recent-match-1', 'conv-fresh-ts-but-old-match-2']);
    expect(getOptionByValue('conv-stale-ts-but-recent-match-1').querySelector('time')).toHaveTextContent(
      formatHitDate('2026-11-24T00:00:00Z')!,
    );
  });

  const lastSearchUrl = () => String(fetchControl.fetchMock.mock.calls
    .filter((call) => String(call[0]).startsWith('/api/palette/search'))
    .at(-1)?.[0]);

  it('sends origin=all by default (PAN-5849)', async () => {
    installConversationResults([conversation('only', 1, '2026-01-01T00:00:00Z')]);
    renderCommandPalette();
    await search();
    expect(lastSearchUrl()).toContain('origin=all');
  });

  it('choosing Me sends origin=mine and stores the choice (PAN-5849)', async () => {
    installConversationResults([conversation('only', 1, '2026-01-01T00:00:00Z')]);
    renderCommandPalette();
    await search();
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    fireEvent.change(screen.getByLabelText('Started by'), { target: { value: 'mine' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(lastSearchUrl()).toContain('origin=mine');
    expect(screen.getByLabelText('Started by')).toHaveValue('mine');
    expect(localStorage.getItem(PALETTE_CONVERSATIONS_ORIGIN_KEY)).toBe('mine');
  });

  it('honors a stored agents filter on the first request (PAN-5849)', async () => {
    localStorage.setItem(PALETTE_CONVERSATIONS_ORIGIN_KEY, 'agents');
    installConversationResults([conversation('only', 1, '2026-01-01T00:00:00Z')]);
    renderCommandPalette();
    await search();
    const searchCalls = fetchControl.fetchMock.mock.calls.filter((call) => String(call[0]).startsWith('/api/palette/search'));
    expect(String(searchCalls[0]?.[0])).toContain('origin=agents');
  });

  it('labels rows You and Agent · from <title> (PAN-5849)', async () => {
    installConversationResults([
      { ...conversation('mine-row', 1, '2026-01-01T00:00:00Z'), startedBy: 'operator' as const },
      { ...conversation('agent-row', 2, '2026-01-02T00:00:00Z'), startedBy: 'agent' as const, startedFrom: 'Flywheel' },
    ] as ReturnType<typeof conversation>[]);
    renderCommandPalette();
    await search();
    expect(screen.getByText('You')).toBeTruthy();
    expect(screen.getByText('Agent · from Flywheel')).toBeTruthy();
  });
});

describe('CommandPalette navigation actions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('offers the pan-flywheel action that opens the restored Flywheel page (PAN-3964)', async () => {
    const user = userEvent.setup();
    const { onNavigate } = renderPalette();

    await user.type(screen.getByPlaceholderText('Search Overdeck'), 'flywheel');

    const option = document.querySelector('[role="option"][data-value="pan-flywheel"]');
    expect(option).not.toBeNull();
    await user.click(option as Element);
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('flywheel'));
  });

  it.each(['loop', 'needs you', 'home'])('lists Open Home first for the query %s, and opens Home (PAN-8037)', async (query) => {
    const user = userEvent.setup();
    const { onNavigate } = renderPalette();

    await user.type(screen.getByPlaceholderText('Search Overdeck'), query);

    const option = document.querySelector('[role="option"][data-value="open-home"]');
    expect(option?.textContent).toContain('Open Home');
    for (const other of ['pan-flywheel', 'open-kanban']) {
      const row = document.querySelector(`[role="option"][data-value="${other}"]`);
      if (row) expect(option!.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.queryByText(/Work: Loop/)).toBeNull();
    await user.click(option as Element);
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('home'));
  });

  it.each(['pull requests', 'prs', 'merge', 'ready to merge'])('leads the query %s to Work, Merge, and not to the Board (PAN-8037)', async (query) => {
    const user = userEvent.setup();
    const { onNavigate } = renderPalette();
    await user.type(screen.getByPlaceholderText('Search Overdeck'), query);
    expect(document.querySelector('[role="option"][data-value="open-kanban"]')).toBeNull();
    const option = document.querySelector('[role="option"][data-value="open-merge"]');
    expect(option?.textContent).toContain('Open Work: Merge');
    await user.click(option as Element);
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('awaiting-merge'));
  });

  it.each(['merge', 'prs', 'pull requests'])('selects Work, Merge first for "%s", above hits inside a word and Gather PRs (PAN-8037)', async (query) => {
    const user = userEvent.setup();
    renderPalette();
    await user.type(screen.getByPlaceholderText('Search Overdeck'), query);
    expect(document.querySelector('[role="option"]')).toHaveAttribute('data-value', 'open-merge');
    expect(getOptionByValue('open-merge')).toHaveAttribute('aria-selected', 'true');
    // Nothing is lost: it only stands lower.
    expect(getOptionByValue(query === 'merge' ? 'emergency-stop' : 'gather-prs')).toBeInTheDocument();
  });

  it('shows Context navigation and opens the Context page', async () => {
    const user = userEvent.setup();
    const { onNavigate } = renderPalette();

    await user.type(screen.getByPlaceholderText('Search Overdeck'), 'context');

    expect(screen.getByText('Navigation')).toBeInTheDocument();
    const contextOption = getOptionByValue('open-context');
    expect(contextOption).toBeInTheDocument();

    await user.click(contextOption);

    await waitFor(() => {
      expect(onNavigate).toHaveBeenCalledWith('context');
    });
  });

  it('shows the Anywhere actions when searching "machine" (PAN-4869)', async () => {
    const user = userEvent.setup();
    renderPalette();

    await user.type(screen.getByPlaceholderText('Search Overdeck'), 'machine');

    expect(screen.getByText('Anywhere')).toBeInTheDocument();
    expect(getOptionByValue('anywhere-link-machine')).toBeInTheDocument();
    expect(getOptionByValue('anywhere-add-fly-machine')).toBeInTheDocument();
    expect(getOptionByValue('anywhere-add-ssh-machine')).toBeInTheDocument();
  });
});

describe('CommandPalette workspaces switcher (PAN-1990)', () => {
  // `ws-issue` is favorited because PAN-3286 FR-13 keeps NON-favorited pipeline
  // worktrees out of this switcher; favoriting it preserves what these three
  // cases actually test (ordering, query matching, selection) with an issue-kind
  // row still present. The hiding behavior itself is covered in
  // workspace-rail-filter.test.tsx.
  const WORKSPACES = [
    { id: 'ws-old', projectId: 'overdeck', kind: 'scratch', origin: 'operator', name: 'old-scratch', issueId: null, isFavorite: false, isArchived: false, title: null, lastAccessedAt: 100 },
    { id: 'ws-fav', projectId: 'overdeck', kind: 'scratch', origin: 'operator', name: 'fav-scratch', issueId: null, isFavorite: true, isArchived: false, title: null, lastAccessedAt: 50 },
    { id: 'ws-issue', projectId: 'overdeck', kind: 'issue', origin: 'pipeline', name: 'feature-pan-9001', issueId: 'PAN-9001', isFavorite: true, isArchived: false, title: null, lastAccessedAt: 200 },
  ];

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    useDashboardStore.setState({ issuesRaw: [], agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: WORKSPACES });
      if (method === 'POST' && url === '/api/workspace-registry/ws-issue/activate') return Response.json({});
      if (method === 'POST' && url === '/api/workspace-registry/ws-issue/run') {
        return Response.json({ sessionName: 'ws-run-wsissue', command: 'npm run dev' });
      }
      return undefined;
    });
  });

  function renderPaletteWithWorkspace(place = 'actions') {
    const onSelectWorkspace = vi.fn();
    const openInDeck = vi.fn();
    const { unmount } = render(
      <DeckNavigationProvider value={{ openInDeck, selectProject: vi.fn() }}>
        <CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} onSelectWorkspace={onSelectWorkspace} />
      </DeckNavigationProvider>,
    );
    if (place === 'workspaces') fireEvent.change(screen.getByLabelText('More places to search'), { target: { value: place } });
    else fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    return { onSelectWorkspace, openInDeck, unmount };
  }

  it('ac1: lists workspaces favorites-first then most-recent-first on open', async () => {
    renderPaletteWithWorkspace('workspaces');

    await waitFor(() => expect(getOptionByValue('workspace-ws-fav')).toBeInTheDocument());
    const options = [
      getOptionByValue('workspace-ws-issue'),
      getOptionByValue('workspace-ws-fav'),
      getOptionByValue('workspace-ws-old'),
    ];
    const order = options.map((o) => o.getAttribute('data-value'));
    // Both favorites first, most-recent among them leading, then non-favorites.
    expect(order).toEqual(['workspace-ws-issue', 'workspace-ws-fav', 'workspace-ws-old']);
  });

  it('ac2: typed input shows only matching workspaces', async () => {
    const user = userEvent.setup();
    renderPaletteWithWorkspace('workspaces');
    await waitFor(() => expect(getOptionByValue('workspace-ws-fav')).toBeInTheDocument());

    await user.type(screen.getByPlaceholderText('Search Overdeck'), 'feature-pan-9001');

    await waitFor(() => expect(getOptionByValue('workspace-ws-issue')).toBeInTheDocument());
    expect(document.querySelector('[data-value="workspace-ws-old"]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-value="workspace-ws-fav"]')).not.toBeInTheDocument();
  });

  it('ac3: selecting a workspace activates it and opens its view', async () => {
    const { onSelectWorkspace } = renderPaletteWithWorkspace('workspaces');
    await waitFor(() => expect(getOptionByValue('workspace-ws-issue')).toBeInTheDocument());

    fireEvent.click(getOptionByValue('workspace-ws-issue'));

    await waitFor(() => {
      expect(onSelectWorkspace).toHaveBeenCalledWith('ws-issue');
    });
    expect(fetchControl.fetchMock).toHaveBeenCalledWith(
      '/api/workspace-registry/ws-issue/activate',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  // PAN-3331 D-10 / FR-8. Review cycle 3: it used to emit BOTH group rows
  // unconditionally, so the default `all` view listed the action twice.
  it('offers exactly one run-workspace-command row in the Actions scope', async () => {
    renderPaletteWithWorkspace();

    await waitFor(() => expect(getOptionByValue('run-workspace-command-actions')).toBeInTheDocument());
    expect(document.querySelectorAll('[role="option"][data-value^="run-workspace-command"]')).toHaveLength(1);
    // Names the workspace it would act on, so the target is never a guess.
    expect(getOptionByValue('run-workspace-command-actions')).toHaveTextContent('feature-pan-9001');
  });

  it('moves the action under Workspaces when the operator filters to that scope, still as one row', async () => {
    renderPaletteWithWorkspace();
    await waitFor(() => expect(getOptionByValue('run-workspace-command-actions')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('More places to search'), { target: { value: 'workspaces' } });

    await waitFor(() => expect(getOptionByValue('run-workspace-command-workspaces')).toBeInTheDocument());
    expect(document.querySelectorAll('[role="option"][data-value^="run-workspace-command"]')).toHaveLength(1);
  });

  // Review finding: the target used to be visibleWorkspaceRows[0], which sorts
  // favorites first and hides collapsed issue worktrees.
  it('targets the newest workspace even when an older one is favorited', async () => {
    renderPaletteWithWorkspace();

    // ws-issue (lastAccessedAt 200) is newer than the favorited ws-fav (50).
    await waitFor(() =>
      expect(getOptionByValue('run-workspace-command-actions')).toHaveTextContent('feature-pan-9001'));
  });

  it('still offers the action when every row is a collapsed pipeline worktree', async () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') {
        return Response.json({
          workspaces: [
            { id: 'ws-hidden', projectId: 'overdeck', kind: 'issue', origin: 'pipeline', name: 'feature-pan-9002', issueId: 'PAN-9002', isFavorite: false, isArchived: false, title: null, lastAccessedAt: 300 },
          ],
        });
      }
      if (method === 'POST' && url === '/api/workspace-registry/ws-hidden/run') {
        return Response.json({ sessionName: 'ws-run-wshidden', command: 'npm run dev' });
      }
      return undefined;
    });
    renderPaletteWithWorkspace();

    await waitFor(() =>
      expect(getOptionByValue('run-workspace-command-actions')).toHaveTextContent('feature-pan-9002'));
  });

  it('ignores archived workspaces when picking the target', async () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') {
        return Response.json({
          workspaces: [
            { id: 'ws-archived', projectId: 'overdeck', kind: 'scratch', origin: 'operator', name: 'archived-scratch', issueId: null, isFavorite: false, isArchived: true, title: null, lastAccessedAt: 900 },
            { id: 'ws-live', projectId: 'overdeck', kind: 'scratch', origin: 'operator', name: 'live-scratch', issueId: null, isFavorite: false, isArchived: false, title: null, lastAccessedAt: 100 },
          ],
        });
      }
      return undefined;
    });
    renderPaletteWithWorkspace();

    await waitFor(() =>
      expect(getOptionByValue('run-workspace-command-actions')).toHaveTextContent('live-scratch'));
  });

  /** The registry answers `rows`, and a start of the run command answers `run`. */
  function answerRun(rows: unknown[], run: () => Response) {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: rows });
      if (method === 'GET' && url === '/api/registered-projects') return Response.json([{ key: 'od', name: 'Overdeck', path: '/p', issuePrefixes: ['PAN'] }]);
      if (method === 'POST' && url.endsWith('/run')) return run();
      return undefined;
    });
  }
  const projectsRead = () => waitFor(() => expect(fetchControl.fetchMock.mock.calls.some(([url]) => String(url) === '/api/registered-projects')).toBe(true));

  it('opens the workspace view after the run of a workspace without an issue', async () => {
    answerRun(WORKSPACES.filter((row) => row.kind === 'scratch'), () => Response.json({ sessionName: 'ws-run-old' }));
    const { onSelectWorkspace, openInDeck } = renderPaletteWithWorkspace();
    await waitFor(() => expect(getOptionByValue('run-workspace-command-actions')).toBeInTheDocument());
    fireEvent.click(getOptionByValue('run-workspace-command-actions'));
    await waitFor(() => expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('ws-old'));
    expect(openInDeck).not.toHaveBeenCalled();
  });

  it('opens the tab Folder of the issue also after a run that failed, and says why it failed (PAN-8030)', async () => {
    const error = vi.spyOn(toast, 'error').mockReturnValue('id');
    answerRun(WORKSPACES, () => Response.json({ error: 'No run command' }, { status: 400 }));
    const { onSelectWorkspace, openInDeck } = renderPaletteWithWorkspace();
    await waitFor(() => expect(getOptionByValue('run-workspace-command-actions')).toBeInTheDocument());
    await projectsRead();
    fireEvent.click(getOptionByValue('run-workspace-command-actions'));
    await waitFor(() => expect(openInDeck).toHaveBeenCalledExactlyOnceWith({ projectKey: 'Overdeck', issueId: 'PAN-9001', tab: 'folder' }));
    expect(error).toHaveBeenCalledExactlyOnceWith('No run command');
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('goes to the address of the issue when the project list is not read and the palette is gone (PAN-8079)', async () => {
    let answerRunRequest: (response: Response) => void = () => {};
    const heldLists: Array<(response: Response) => void> = [];
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: WORKSPACES });
      if (method === 'GET' && url === '/api/registered-projects') return new Promise<Response>((resolve) => { heldLists.push(resolve); });
      if (method === 'POST' && url.endsWith('/run')) return new Promise<Response>((resolve) => { answerRunRequest = resolve; });
      return undefined;
    });
    window.history.replaceState(null, '', '/resources');
    const leaveDrawerHost = registerDrawerHost();
    try {
      const { openInDeck, unmount } = renderPaletteWithWorkspace();
      await waitFor(() => expect(getOptionByValue('run-workspace-command-actions')).toBeInTheDocument());
      fireEvent.click(getOptionByValue('run-workspace-command-actions'));
      await waitFor(() => expect(fetchControl.fetchMock).toHaveBeenCalledWith('/api/workspace-registry/ws-issue/run', expect.anything()));
      unmount();
      await act(async () => { answerRunRequest(Response.json({ sessionName: 'ws-run-wsissue', command: 'npm run dev' })); });
      await waitFor(() => expect(window.location.pathname + window.location.search).toBe('/issues/PAN-9001?tab=folder'));
      expect(openInDeck).not.toHaveBeenCalled();
      expect(useDashboardStore.getState().drawer.issueId).toBeNull();
    } finally {
      // The strict fetch mock waits for every request at the end of the test.
      for (const answer of heldLists) answer(Response.json([]));
      leaveDrawerHost();
      window.history.replaceState(null, '', '/');
    }
  });

  it('starts the run command for the most recently used workspace and opens its folder', async () => {
    answerRun(WORKSPACES, () => Response.json({ sessionName: 'ws-run-wsissue', command: 'npm run dev' }));
    const { onSelectWorkspace, openInDeck } = renderPaletteWithWorkspace();
    await waitFor(() => expect(getOptionByValue('run-workspace-command-actions')).toBeInTheDocument());
    await projectsRead();

    fireEvent.click(getOptionByValue('run-workspace-command-actions'));

    await waitFor(() => {
      expect(fetchControl.fetchMock).toHaveBeenCalledWith(
        '/api/workspace-registry/ws-issue/run',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    await waitFor(() => expect(openInDeck).toHaveBeenCalledExactlyOnceWith({ projectKey: 'Overdeck', issueId: 'PAN-9001', tab: 'folder' }));
    expect(onSelectWorkspace).not.toHaveBeenCalled();
  });
});

describe('CommandPalette new-workspace action (PAN-3330 FR-6b)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useDashboardStore.setState({ issuesRaw: [], agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('opens the dialog through the callback rather than calling an API', () => {
    const onNewWorkspace = vi.fn();
    render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} onNewWorkspace={onNewWorkspace} />);

    selectPaletteResult(getOptionByValue('new-workspace'));

    expect(onNewWorkspace).toHaveBeenCalledTimes(1);
  });

  it('keeps the action visible under both the Actions and Workspaces scope chips', () => {
    render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} onNewWorkspace={vi.fn()} />);

    for (const scope of ['Actions', 'Workspaces']) {
      if (scope === 'Actions') fireEvent.click(screen.getByRole('button', { name: scope }));
      else fireEvent.change(screen.getByLabelText('More places to search'), { target: { value: 'workspaces' } });
      expect(getOptionByValue('new-workspace')).toBeDefined();
    }
  });

  it('omits the action entirely when no handler is supplied', () => {
    render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    expect(getOptionByValue('start-cloister')).toBeDefined();
    expect(document.querySelector('[role="option"][data-value="new-workspace"]')).toBeNull();
  });
});

describe('CommandPalette shutdown and emergency-stop actions (PAN-5342)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useDashboardStore.setState({ issuesRaw: [], agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['reboot', 'shutdown', 'shut down', 'power off', 'quit'])('finds "Shut down Overdeck" for the query "%s"', (query) => {
    renderCommandPalette();
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: query } });
    expect(getOptionByValue('shutdown')).toHaveTextContent('Shut down Overdeck');
  });

  it('opens the shutdown dialog through its window event, calling no API', () => {
    const opened = vi.fn();
    window.addEventListener('pan:shutdown-open', opened);
    renderCommandPalette();
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    selectPaletteResult(getOptionByValue('shutdown'));
    expect(opened).toHaveBeenCalledTimes(1);
    window.removeEventListener('pan:shutdown-open', opened);
  });

  it('opens the emergency-stop confirm instead of calling a route (D-16)', () => {
    const opened = vi.fn();
    window.addEventListener('pan:emergency-stop-open', opened);
    renderCommandPalette();
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    selectPaletteResult(getOptionByValue('emergency-stop'));
    expect(opened).toHaveBeenCalledTimes(1);
    window.removeEventListener('pan:emergency-stop-open', opened);
  });
});

describe('CommandPalette restart-recovery action (PAN-6011)', () => {
  it('shows Review restart recovery… in Actions', () => {
    renderCommandPalette();
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    expect(getOptionByValue('review-restart-recovery')).toHaveTextContent('Review restart recovery…');
  });
});

describe('CommandPalette new-conversation-with-options action (PAN-4486)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useDashboardStore.setState({ issuesRaw: [], agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
    useNewConversationDialogStore.setState({ open: false, preset: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists the action for a matching query and opens the dialog with no project preset', () => {
    renderCommandPalette();

    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'conversation with options' } });
    selectPaletteResult(getOptionByValue('new-conversation-with-options'));

    expect(useNewConversationDialogStore.getState()).toMatchObject({ open: true, preset: {} });
  });
});

describe('CommandPalette conversations scope chip (PAN-3705)', () => {
  const conversation = (id: string, rank: number) => ({
    sessionId: id,
    conversationId: id,
    projectId: 'overdeck',
    projectKey: 'overdeck',
    title: null,
    archived: false,
    matchTier: 'text',
    hitCount: 1,
    role: 'assistant',
    ts: '2026-06-02T01:00:00.000Z',
    byteOffset: rank,
    displayContent: id,
    excerpt: id,
    excerptSegments: [{ text: id, match: true }],
    rank,
  });

  const conversationValues = () => Array.from(document.querySelectorAll('[role="option"][data-value]'))
    .map((option) => option.getAttribute('data-value'));

  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/');
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [issue({ identifier: 'PAN-42', title: 'Alpha command issue' })],
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders a Conversations chip alongside the other type chips with zero conversation results (AC1)', () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({ observations: [], conversations: [], memory: [], summaries: [] });
      }
      return undefined;
    });

    renderCommandPalette();

    expect(screen.getByRole('button', { name: 'Conversations' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Actions' })).toBeInTheDocument();
  });

  it('filters to only conversation rows when the Conversations chip is activated by click and by Enter (AC2)', async () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({
          observations: [],
          conversations: [conversation('hit-a', 1)],
          memory: [],
          summaries: [],
        });
      }
      return undefined;
    });

    renderCommandPalette();
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'Alpha' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });

    // Both an issue row and a conversation row are present before scoping.
    expect(getOptionByValue('issue-PAN-42')).toBeInTheDocument();
    expect(conversationValues().some((v) => v?.startsWith('conv-'))).toBe(true);

    const chip = screen.getByRole('button', { name: 'Conversations' });
    fireEvent.click(chip);
    expect(conversationValues().every((v) => v?.startsWith('conv-'))).toBe(true);
    expect(document.querySelector('[role="option"][data-value="issue-PAN-42"]')).toBeNull();

    // Reset and repeat via Enter on the focused chip button — user-event
    // replicates the browser's default "Enter activates a focused button"
    // behavior, which a plain keydown fireEvent does not. The scope toggle
    // itself is synchronous state, so switching off fake timers here (the
    // debounced search above already settled) doesn't change what's asserted.
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    vi.useRealTimers();
    const user = userEvent.setup();
    // Re-query: the click above re-rendered the chip row.
    const chipAgain = screen.getByRole('button', { name: 'Conversations' });
    chipAgain.focus();
    await user.keyboard('{Enter}');
    expect(conversationValues().every((v) => v?.startsWith('conv-'))).toBe(true);
    expect(document.querySelector('[role="option"][data-value="issue-PAN-42"]')).toBeNull();
  });

  it('shows every result type again once the All chip is activated (AC3)', async () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({
          observations: [],
          conversations: [conversation('hit-a', 1)],
          memory: [],
          summaries: [],
        });
      }
      return undefined;
    });

    renderCommandPalette();
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'Alpha' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    expect(document.querySelector('[role="option"][data-value="issue-PAN-42"]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(getOptionByValue('issue-PAN-42')).toBeInTheDocument();
    expect(conversationValues().some((v) => v?.startsWith('conv-'))).toBe(true);
  });

  it('keeps the Conversations scope active on open with initialScope, instead of resetting to All (AC4)', () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({ observations: [], conversations: [], memory: [], summaries: [] });
      }
      return undefined;
    });

    render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} initialScope="conversations" />);

    const chip = screen.getByRole('button', { name: 'Conversations' });
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelector('[role="option"][data-value="issue-PAN-42"]')).toBeNull();
  });

  // PAN-7374 D-4: Ctrl+J in an open palette changes the scope and keeps the text.
  it('keeps the typed text when the scope preset changes', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const palette = (initialScope: 'all' | 'conversations') => (
      <QueryClientProvider client={client}>
        <CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} initialScope={initialScope} />
      </QueryClientProvider>
    );
    const { rerender } = testingRender(palette('all'));
    const input = screen.getByPlaceholderText('Search Overdeck');
    fireEvent.change(input, { target: { value: 'needle' } });

    rerender(palette('conversations'));

    expect(input).toHaveValue('needle');
    expect(screen.getByRole('button', { name: 'Conversations' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('renders conversation hits in ascending rank order under the Conversations scope (AC5)', async () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({
          observations: [],
          conversations: [conversation('second', 2), conversation('first', 1)],
          memory: [],
          summaries: [],
        });
      }
      return undefined;
    });

    renderCommandPalette();
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'conversation' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    expect(conversationValues()).toEqual(['conv-first-1', 'conv-second-2']);
  });

  it('shows scope-aware empty-query copy under the Conversations scope (AC1)', () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({ observations: [], conversations: [], memory: [], summaries: [] });
      }
      return undefined;
    });

    renderCommandPalette();
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));

    expect(screen.getByText('Type to search conversations…')).toBeInTheDocument();
    expect(screen.queryByText('Start typing…')).toBeNull();
  });

  it('shows scope-aware loading copy while a conversation search is in flight (AC2)', async () => {
    let resolveSearch: (response: Response) => void = () => {};
    const pendingSearch = new Promise<Response>((resolve) => { resolveSearch = resolve; });
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) return pendingSearch;
      return undefined;
    });

    renderCommandPalette();
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'zzzz-no-local-match' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });

    expect(screen.getByText('Searching conversations…')).toBeInTheDocument();
    expect(screen.queryByText('Searching conversations & memory…')).toBeNull();

    // Resolve the in-flight request so afterEach's assertNoUnexpectedRequests doesn't hang.
    resolveSearch(Response.json({ observations: [], conversations: [], memory: [], summaries: [] }));
    await act(async () => { await pendingSearch; });
  });

  it('keeps the loading row, not No results, when a superseded search aborts while the newer one is in flight', async () => {
    const pending: Array<{ url: string; resolve: (response: Response) => void }> = [];
    fetchControl = installPaletteFetchMock(({ method, url, init }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          pending.push({ url, resolve });
        });
      }
      return undefined;
    });

    renderCommandPalette();
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    const input = screen.getByPlaceholderText('Search Overdeck');
    fireEvent.change(input, { target: { value: 'anywher' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    fireEvent.change(input, { target: { value: 'anywhere' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });

    // The "anywher" request was aborted; the "anywhere" request is still pending.
    expect(pending.at(-1)?.url).toContain('q=anywhere&');
    expect(screen.getByText('Searching conversations…')).toBeInTheDocument();
    expect(screen.queryByText('No results for "anywhere"')).toBeNull();

    pending.at(-1)?.resolve(Response.json({ observations: [], conversations: [], memory: [], summaries: [] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('No results for "anywhere"')).toBeInTheDocument();
  });

  it('shows a search-unavailable error instead of No results on a 500 and keeps the Conversations scope active (AC3, PAN-3975)', async () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) return new Response(null, { status: 500 });
      return undefined;
    });

    renderCommandPalette();
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'zzzz-no-local-match' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });

    // A failed search request must not read as "zero results" (PAN-3975).
    expect(screen.getByText('Search unavailable (HTTP 500): sign in again / try again')).toBeInTheDocument();
    expect(screen.queryByText('No results for "zzzz-no-local-match"')).toBeNull();
    expect(screen.getByRole('button', { name: 'Conversations' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows the search-unavailable error copy on a 401 (expired session), not No results (PAN-3975)', async () => {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) return new Response(null, { status: 401 });
      return undefined;
    });

    renderCommandPalette();
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'zzzz-no-local-match' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });

    expect(screen.getByText('Search unavailable (HTTP 401): sign in again / try again')).toBeInTheDocument();
    expect(screen.queryByText(/No results for/)).toBeNull();
  });
});

describe('CommandPalette Files scope (PAN-5289)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/');
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [],
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    explorerRpc.searchFiles.mockReset();
    explorerRpc.searchFiles.mockResolvedValue({ paths: ['src/fuzzy-zap.ts'] });
  });

  afterEach(() => {
    useActiveDock.setState({ current: null });
    vi.useRealTimers();
  });

  it('shows the mounted dock files under a Files chip even when the label does not contain the query', async () => {
    const openFile = vi.fn();
    useActiveDock.setState({
      current: { deckKey: 'p', activePaneId: 'a1', rootId: 'project:p', changedPaths: new Set(['src/fuzzy-zap.ts']), openFile, revealFile: vi.fn() },
    });
    renderCommandPalette();
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'fza' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    const row = getOptionByValue('file-src/fuzzy-zap.ts');
    expect(row).toHaveTextContent('changed here');
    expect(screen.getByRole('option', { name: 'Files' })).toBeInTheDocument();
    selectPaletteResult(row);
    expect(openFile).toHaveBeenCalledWith('src/fuzzy-zap.ts');
  });

  it('lists no files without a mounted dock', async () => {
    renderCommandPalette();
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: 'fza' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(document.querySelector('[role="option"][data-value^="file-"]')).toBeNull();
    expect(explorerRpc.searchFiles).not.toHaveBeenCalled();
  });
});

describe('CommandPalette search timeout (PAN-5447)', () => {
  /** A palette search that never answers; it rejects with an AbortError once its signal aborts. */
  function hangingSearch(init?: RequestInit): Promise<Response> {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
  }

  function installSearchMock(answer: (url: string, init?: RequestInit) => Promise<Response> | Response) {
    fetchControl = installPaletteFetchMock(({ method, url, init }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) return answer(url, init);
      return undefined;
    });
  }

  function typeQuery(value: string) {
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value } });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    useDashboardStore.setState({ issuesRaw: [], agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows "Search timed out after 10 s. Try again." when the search request does not settle within 10 s', async () => {
    const searchSignals: AbortSignal[] = [];
    installSearchMock((_url, init) => {
      if (init?.signal) searchSignals.push(init.signal);
      return hangingSearch(init);
    });
    render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} initialScope="conversations" />);

    typeQuery('needle');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(screen.getByText('Searching conversations…')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(screen.getByText('Search timed out after 10 s. Try again.')).toBeInTheDocument();
    expect(screen.queryByText('Searching conversations…')).not.toBeInTheDocument();
    expect(screen.queryByText(/Search unavailable/)).not.toBeInTheDocument();
    expect(searchSignals).toHaveLength(1);
    expect(searchSignals[0]?.aborted).toBe(true);
  });

  it('a superseded search does not show the timeout message', async () => {
    installSearchMock((url, init) => (url.includes('q=needle&')
      ? hangingSearch(init)
      : Response.json({ observations: [], conversations: [], memory: [], summaries: [] })));
    render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} initialScope="conversations" />);

    typeQuery('needle');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    typeQuery('needles');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(screen.queryByText('Search timed out after 10 s. Try again.')).not.toBeInTheDocument();
    expect(screen.getByText('No results for "needles"')).toBeInTheDocument();
  });

  it('shows the timeout notice even when other rows match the query', async () => {
    installSearchMock((_url, init) => hangingSearch(init));
    renderCommandPalette();

    typeQuery('new');
    // Debounce first: the request (and its 10 s timer) starts only after this act flushes the effect.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(screen.getByText('Search timed out after 10 s. Try again.')).toBeInTheDocument();
    // A static action row that also matches "new" stays visible next to the notice.
    expect(getOptionByValue('new-conversation-with-options')).toBeInTheDocument();
  });
});

describe('CommandPalette semantic search notice (PAN-5850)', () => {
  function answerSearch(conversationSemantic: unknown, more: Record<string, unknown> = {}) {
    fetchControl = installPaletteFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/palette/commands') return Response.json({ commands: [] });
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url.startsWith('/api/palette/search')) {
        return Response.json({ observations: [], conversations: [], memory: [], summaries: [], conversationSemantic, ...more });
      }
      return undefined;
    });
  }

  async function search(query: string, onClose = vi.fn()) {
    render(<CommandPalette isOpen onClose={onClose} onNavigate={vi.fn()} initialScope="conversations" />);
    fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: query } });
    await waitFor(() => expect(fetchControl.fetchMock.mock.calls.some((call) => String(call[0]).startsWith('/api/palette/search'))).toBe(true));
    await waitFor(() => expect(screen.queryByText('Searching conversations…')).not.toBeInTheDocument());
  }

  beforeEach(() => {
    useDashboardStore.setState({ issuesRaw: [], agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it.each([
    [{ state: 'dropped', reason: 'timed-out' }, 'Keyword and title matches only. Meaning-based search took too long and was skipped.'],
    [{ state: 'dropped', reason: 'embed-failed' }, 'Keyword and title matches only. Meaning-based search failed for this query.'],
    [{ state: 'building', progressPercent: 42 }, 'Keyword and title matches only. Meaning-based search is being prepared (42% done).'],
  ])('shows the notice for %j', async (status, text) => {
    answerSearch(status);
    await search('needle');

    const notice = await screen.findByTestId('palette-semantic-notice');
    expect(notice).toHaveTextContent(text);
    expect(notice).toHaveAttribute('role', 'status');
  });

  it('names the harnesses that are not fully searched, also beside hits (PAN-2649)', async () => {
    const text = 'Not fully searched: Codex (412 of 1,150 conversations still being indexed).';
    const hit = {
      sessionId: 's', conversationId: 'c', projectId: '', projectKey: null, title: 'A needle', archived: false, matchTier: 'title',
      hitCount: 0, role: '', ts: null, byteOffset: null, displayContent: '', excerpt: '', excerptSegments: [], rank: 1,
    };
    answerSearch({ state: 'dropped', reason: 'timed-out' }, { conversations: [hit], conversationCoverage: { text, missing: [] } });
    await search('needle');

    for (const name of ['Conversations', 'All']) {
      fireEvent.click(screen.getByRole('button', { name }));
      const row = getOptionByValue('conv-s-title');
      const coverage = screen.getByTestId('palette-coverage-notice');
      const semantic = screen.getByTestId('palette-semantic-notice');
      expect(coverage).toHaveTextContent(text);
      expect(semantic).toHaveTextContent('Meaning-based search took too long');
      for (const notice of [coverage, semantic]) {
        expect(notice.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
    }
    fireEvent.click(screen.getByRole('button', { name: 'Issues' }));
    expect(screen.queryByTestId('palette-coverage-notice')).toBeNull();
    expect(screen.queryByTestId('palette-semantic-notice')).toBeNull();
  });

  it.each([[{ state: 'ok' }], [{ state: 'off' }]])('shows no notice for %j', async (status) => {
    answerSearch(status);
    await search('needle');

    expect(screen.queryByTestId('palette-semantic-notice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('palette-coverage-notice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('palette-search-offer')).not.toBeInTheDocument();
  });

  describe('without an OpenAI key (PAN-8159)', () => {
    const NO_KEY = { state: 'off', reason: 'no-key' };
    const HIT = {
      sessionId: 'a', conversationId: 'a', projectId: '', projectKey: null, title: 'needle in the title', archived: false, matchTier: 'title', hitCount: 0,
      role: '', ts: '2026-12-30T01:00:00.000Z', byteOffset: null, displayContent: 'needle in the title', excerpt: '', excerptSegments: [], rank: 1,
    };

    beforeEach(() => { window.history.replaceState(null, '', '/'); sessionStorage.clear(); });
    afterEach(() => { window.history.replaceState(null, '', '/'); sessionStorage.clear(); });

    it('shows one quiet offer before coverage and results in Conversations and All', async () => {
      answerSearch(NO_KEY, { conversations: [HIT], conversationCoverage: { text: 'Not fully searched: Codex' } });
      await search('ne');

      for (const name of ['Conversations', 'All']) {
        fireEvent.click(screen.getByRole('button', { name }));
        const offer = screen.getByTestId('palette-search-offer');
        const coverage = screen.getByTestId('palette-coverage-notice');
        expect(offer).toHaveTextContent('Overdeck can also search inside conversations, with an OpenAI key. Set it up');
        expect(offer).not.toHaveAttribute('role');
        expect(screen.queryByTestId('palette-semantic-notice')).not.toBeInTheDocument();
        expect(offer.compareDocumentPosition(coverage) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(coverage.compareDocumentPosition(getOptionByValue('conv-a-title')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
      fireEvent.click(screen.getByRole('button', { name: 'Issues' }));
      expect(screen.queryByTestId('palette-search-offer')).not.toBeInTheDocument();
    });

    it('shows no line for one character, and none in the actions scope', async () => {
      answerSearch(NO_KEY, { conversations: [HIT] });
      render(<CommandPalette isOpen onClose={vi.fn()} onNavigate={vi.fn()} />);
      const input = screen.getByPlaceholderText('Search Overdeck');
      fireEvent.change(input, { target: { value: 'new' } });
      expect(await screen.findAllByTestId('palette-search-offer')).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
      expect(screen.queryByTestId('palette-search-offer')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'All' }));
      expect(await screen.findByTestId('palette-search-offer')).toBeInTheDocument();
      fireEvent.change(input, { target: { value: 'n' } });
      expect(screen.queryByTestId('palette-search-offer')).not.toBeInTheDocument();
    });

    it.each(['a click', 'Enter'])('opens the setting by %s, and no result', async (how) => {
      answerSearch(NO_KEY, { conversations: [HIT] });
      const onClose = vi.fn();
      await search('needle', onClose);
      const button = await screen.findByRole('button', { name: 'Set it up' });
      const user = userEvent.setup();
      if (how === 'Enter') {
        screen.getByLabelText('Sort by').focus();
        await user.tab();
        expect(button).toHaveFocus();
        await user.keyboard('{Enter}');
      } else {
        await user.click(button);
      }

      expect(onClose).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(window.location.pathname).toBe('/settings'));
      expect(sessionStorage.getItem('overdeck.settingsSection')).toBe('conversation-search');
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});

describe('CommandPalette Appearance row (PAN-7928)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.removeItem('overdeck.settingsSection');
  });

  afterEach(() => {
    vi.useRealTimers();
    sessionStorage.removeItem('overdeck.settingsSection');
  });

  it.each(['appearance', 'theme', 'dark', 'light', 'contrast', 'font', 'text size', 'colors'])('finds Appearance by %s', (word) => {
    const { onNavigate } = renderPalette();
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Overdeck' }), { target: { value: word } });
    selectPaletteResult(getOptionByValue('open-appearance'));
    expect(onNavigate).toHaveBeenCalledWith('settings');
    expect(sessionStorage.getItem('overdeck.settingsSection')).toBe('appearance');
  });
});
