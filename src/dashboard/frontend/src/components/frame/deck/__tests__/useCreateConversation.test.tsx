import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useCreateConversation } from '../useCreateConversation';
import { useNewConversationDefaults } from '../newConversationDefaults';
import { TestDeckNavigationProvider, type DeckNavigationCall } from '../deckNavigation';
import { flushPanesPersistence, usePanesStore } from '../../../../lib/panesStore';
import { resetDeckLayoutStore, selectDeckLayout, useDeckLayoutStore } from '../../../../lib/deckLayoutStore';
import { collectLeafIds } from '../../../../lib/paneLayout';
import { useCommandDeckSelection } from '../../../../lib/commandDeckSelection';
import { NO_PROJECT_KEY } from '../../../CommandDeck/projectsData';
import { useDashboardStore } from '../../../../lib/store';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }));

let client: QueryClient;
let calls: DeckNavigationCall[];
let response: { ok: boolean; status: number; body: unknown };
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  calls = [];
  response = { ok: true, status: 200, body: { id: 42, name: 'new-conv', title: 'Agent' } };
  fetchMock = vi.fn(async () => ({ ok: response.ok, status: response.status, json: async () => response.body }));
  vi.stubGlobal('fetch', fetchMock);
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
  useCommandDeckSelection.setState({ selectedConversation: null, selectedFeature: null });
  useNewConversationDefaults.setState({ model: 'claude-sonnet-4-6', harness: 'claude-code', effort: 'high' });
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={client}>
      <TestDeckNavigationProvider calls={calls}>{children}</TestDeckNavigationProvider>
    </QueryClientProvider>
  );
}

const postBody = () => {
  const post = fetchMock.mock.calls.find(([url, init]) => url === '/api/conversations' && init?.method === 'POST');
  return JSON.parse(String(post?.[1]?.body));
};

// PAN-6057 WI-25: a plan-usage snapshot whose Claude weekly window is used up.
function exhaustedClaude() {
  const account = (provider: string, limitReached: boolean) => ({
    key: `${provider}:native`, provider, label: provider, email: null, isNative: true, plan: null, status: 'ok' as const, error: null,
    stale: false, source: 'oauth' as const, checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
    windows: [{ id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: limitReached ? 100 : 10, resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), windowMinutes: 10080, modelScope: null, limitReached }],
  });
  return {
    generatedAt: '2026-12-05T12:00:00.000Z', refreshMinutes: 5, claudePolling: true,
    providers: (['claude', 'codex'] as const).map((id) => ({ id, name: id, plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: `${id}:native`, accounts: [account(id, id === 'claude')] })),
  };
}

describe('useCreateConversation fallback model (PAN-6057)', () => {
  afterEach(() => useDashboardStore.setState({ planUsage: null } as Parameters<typeof useDashboardStore.setState>[0]));

  it('posts the default model when no fallback is set, even with the plan used up (fallback-resolve.ac4)', async () => {
    useDashboardStore.setState({ planUsage: exhaustedClaude() } as Parameters<typeof useDashboardStore.setState>[0]);
    const { result } = renderHook(() => useCreateConversation('proj'), { wrapper });
    await act(async () => { await result.current.create('proj'); });
    expect(postBody()).toMatchObject({ model: 'claude-sonnet-4-6', harness: 'claude-code' });
  });

  it('posts the fallback model and says so when the default plan is used up', async () => {
    useDashboardStore.setState({ planUsage: exhaustedClaude() } as Parameters<typeof useDashboardStore.setState>[0]);
    client.setQueryData(['settings'], { usage: { fallback_model: 'gpt-5.6' } });
    const { result } = renderHook(() => useCreateConversation('proj'), { wrapper });
    await act(async () => { await result.current.create('proj'); });
    expect(postBody()).toMatchObject({ model: 'gpt-5.6' });
    // No harness: the server picks the fallback's provider harness, not the default model's claude-code.
    expect(postBody()).not.toHaveProperty('harness');
    expect(vi.mocked(toast)).toHaveBeenCalledWith(expect.stringMatching(/^Using gpt-5\.6: Claude is out of usage · resets /));
  });
});

describe('useCreateConversation (PAN-5293 WI-5)', () => {
  it('POSTs model, harness and projectKey without context opt-outs, opens the pane and calls openInDeck (PAN-4486)', async () => {
    localStorage.setItem('overdeck.commandDeck.newConversationContext', '{"bareContext":true,"skipClaudeMd":true}');
    const onCreated = vi.fn();
    const { result } = renderHook(() => useCreateConversation('proj', onCreated), { wrapper });

    let outcome: unknown;
    await act(async () => {
      outcome = await result.current.create('proj');
    });

    expect(outcome).toEqual({ name: 'new-conv' });
    const body = postBody();
    expect(body).toMatchObject({ model: 'claude-sonnet-4-6', harness: 'claude-code', projectKey: 'proj' });
    expect(body).not.toHaveProperty('bareContext');
    expect(body).not.toHaveProperty('skipClaudeMd');
    expect(calls).toEqual([{ method: 'openInDeck', target: { projectKey: 'proj', conversationRouteKey: '42' } }]);
    expect(useCommandDeckSelection.getState().selectedConversation).toBe('new-conv');
    expect(usePanesStore.getState().panesByWorkspace.proj).toEqual(expect.arrayContaining([
      expect.objectContaining({ paneType: 'agent', conversationId: 'new-conv' }),
    ]));
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 42, name: 'new-conv' }));
    localStorage.removeItem('overdeck.commandDeck.newConversationContext');
  });

  it('adds first-message attachments, the draft id and the issue when given (PAN-6041)', async () => {
    const { result } = renderHook(() => useCreateConversation('proj'), { wrapper });
    await act(async () => {
      await result.current.create('proj', undefined, 'Apply these 2 notes from the browser on a.test/x.', undefined, {
        attachments: ['/home/op/.overdeck/conversation-attachments/draft-0f8fad5b-d9cb-469f-a165-70867728950e/a.png'],
        draftId: '0f8fad5b-d9cb-469f-a165-70867728950e',
        issueId: 'PAN-1',
      });
    });
    expect(postBody()).toMatchObject({
      message: 'Apply these 2 notes from the browser on a.test/x.',
      attachments: ['/home/op/.overdeck/conversation-attachments/draft-0f8fad5b-d9cb-469f-a165-70867728950e/a.png'],
      draftId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      issueId: 'PAN-1',
    });
  });

  it('resolves to the server error and toasts it', async () => {
    response = { ok: false, status: 500, body: { error: 'boom' } };
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => useCreateConversation('proj'), { wrapper });

    let outcome: unknown;
    await act(async () => {
      outcome = await result.current.create('proj');
    });

    expect(outcome).toEqual({ error: 'boom' });
    expect(toast.error).toHaveBeenCalledWith('boom');
    expect(calls).toEqual([]);
    consoleError.mockRestore();
  });

  it('createForAgent in the No-project bucket creates an unscoped conversation there', async () => {
    const { result } = renderHook(() => useCreateConversation(NO_PROJECT_KEY), { wrapper });
    await act(async () => {
      await result.current.createForAgent('codex');
    });

    const body = postBody();
    expect(body).not.toHaveProperty('projectKey');
    expect(body.harness).toBe('codex');
    expect(calls).toEqual([{ method: 'openInDeck', target: { projectKey: NO_PROJECT_KEY, conversationRouteKey: '42' } }]);
  });
});

describe('useCreateConversation in the All projects deck (PAN-5343 H-D13)', () => {
  const ALL = '__all-projects__';

  beforeEach(() => {
    flushPanesPersistence();
    localStorage.clear();
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
    resetDeckLayoutStore();
  });

  it('creates in the last real project and opens beside the focused pane in the All deck', async () => {
    localStorage.setItem('overdeck.ui.lastProjectKey', 'overdeck');
    const existing = usePanesStore.getState().addPane(ALL, { paneType: 'agent', label: 'Old', conversationId: 'old-conv' });
    const { result } = renderHook(() => useCreateConversation(ALL), { wrapper });
    await act(async () => {
      await result.current.createForAgent('claude-code');
    });

    expect(postBody().projectKey).toBe('overdeck');
    expect(JSON.stringify(postBody())).not.toContain('__all-projects__');
    expect(calls).toEqual([{ method: 'openInDeck', target: { projectKey: ALL, conversationRouteKey: '42' } }]);
    const panes = usePanesStore.getState().panesByWorkspace[ALL] ?? [];
    const created = panes.find((p) => p.conversationId === 'new-conv');
    expect(collectLeafIds(selectDeckLayout(ALL)(useDeckLayoutStore.getState())!)).toEqual([existing, created!.paneId]);
    expect(usePanesStore.getState().panesByWorkspace.overdeck).toBeUndefined();
  });

  it('creates unscoped when there is no last real project', async () => {
    localStorage.setItem('overdeck.ui.lastProjectKey', '__no-project__');
    const { result } = renderHook(() => useCreateConversation(ALL), { wrapper });
    await act(async () => {
      await result.current.create(undefined);
    });
    expect(postBody()).not.toHaveProperty('projectKey');
    expect(calls).toEqual([{ method: 'openInDeck', target: { projectKey: ALL, conversationRouteKey: '42' } }]);
  });
});
