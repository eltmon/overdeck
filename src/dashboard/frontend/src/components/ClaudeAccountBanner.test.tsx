import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ClaudeAccountBanner, type MoveStrandedResult, type StrandedSession, type StrandedSessionsStatus } from './ClaudeAccountBanner';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

function session(over: Partial<StrandedSession> = {}): StrandedSession {
  return {
    key: 'agent-pan-1',
    kind: 'work',
    label: 'PAN-1',
    issueId: 'PAN-1',
    conversationId: null,
    agentId: 'agent-pan-1',
    reason: 'launched-on-old-account',
    busy: false,
    lastError: null,
    live: true,
    queued: false,
    ...over,
  };
}

function status(sessions: StrandedSession[]): StrandedSessionsStatus {
  return { signedIn: true, sessions, checkedAt: '2026-12-09T20:00:00.000Z' };
}

const EMPTY_RESULT: MoveStrandedResult = { moved: [], busy: [], gone: [], failed: [] };

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderBanner(queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ClaudeAccountBanner />
    </QueryClientProvider>,
  );
}

describe('ClaudeAccountBanner (ac1)', () => {
  it('renders nothing when the GET returns an empty sessions list', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([]) }));

    const { container } = renderBanner();

    await waitFor(() => expect(container.querySelector('[data-component="claude-account-banner"]')).toBeNull());
  });
});

describe('ClaudeAccountBanner (ac2)', () => {
  it("renders the passive count message and a secondary 'Move all now' button for two stranded sessions", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([session({ key: 'a' }), session({ key: 'b', label: 'PAN-2', issueId: 'PAN-2' })]),
    }));

    renderBanner();

    expect(await screen.findByText('2 sessions are on the old account. Each moves the next time it is used.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move all now' })).toBeInTheDocument();
  });

  it('uses singular phrasing for one stranded session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session()]) }));

    renderBanner();

    expect(await screen.findByText('1 session is on the old account. It moves the next time it is used.')).toBeInTheDocument();
  });
});

describe('ClaudeAccountBanner (ac3)', () => {
  it('POSTs to move-stranded and refetches the GET on click', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => status([session()]) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => EMPTY_RESULT })
      .mockResolvedValueOnce({ ok: true, json: async () => status([]) });
    vi.stubGlobal('fetch', fetchMock);

    renderBanner();

    fireEvent.click(await screen.findByRole('button', { name: 'Move all now' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/accounts/move-stranded', { method: 'POST' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/plan-usage/accounts/stranded');
  });
});

describe('ClaudeAccountBanner (ac4)', () => {
  it("expanding 'Show sessions' renders 'failed: boom' for a session with lastError", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([session({ lastError: 'boom', reason: 'move-failed', live: false })]),
    }));

    renderBanner();

    fireEvent.click(await screen.findByText('Show sessions'));

    expect(await screen.findByText(/failed: boom/)).toBeInTheDocument();
  });

  it("renders a queued busy row as 'busy — moves when idle'", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session({ busy: true, queued: true })]) }));

    renderBanner();

    fireEvent.click(await screen.findByText('Show sessions'));

    expect(await screen.findByText(/busy — moves when idle/)).toBeInTheDocument();
  });
});

describe('ClaudeAccountBanner (PAN-6360 per-row Move now)', () => {
  it('a row\'s Move now POSTs only that key, then refetches', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => status([session({ key: 'a' }), session({ key: 'b', label: 'PAN-2', issueId: 'PAN-2' })]) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ...EMPTY_RESULT, moved: ['b'] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => status([session({ key: 'a' })]) });
    vi.stubGlobal('fetch', fetchMock);

    renderBanner();

    fireEvent.click(await screen.findByText('Show sessions'));
    const buttons = await screen.findAllByRole('button', { name: 'Move now' });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/accounts/move-stranded', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: ['b'] }),
    }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  });

  it("renders a busy row that is not queued as plain 'busy'", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session({ busy: true })]) }));

    renderBanner();

    fireEvent.click(await screen.findByText('Show sessions'));

    expect(await screen.findByText(/— busy$/)).toBeInTheDocument();
  });

  it('Move now sits beside the row link and never navigates (PAN-6359 + PAN-6360)', async () => {
    window.history.pushState({}, '', '/');
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => status([session()]) })
      .mockResolvedValue({ ok: true, status: 200, json: async () => EMPTY_RESULT }));

    renderBanner();
    fireEvent.click(await screen.findByText('Show sessions'));
    const moveNow = screen.getByRole('button', { name: 'Move now' });

    expect(moveNow.closest('a')).toBeNull();
    fireEvent.click(moveNow);
    expect(window.location.pathname).toBe('/');
  });
});

describe('ClaudeAccountBanner: row links (PAN-6359)', () => {
  afterEach(() => {
    window.history.pushState({}, '', '/');
  });

  it('renders a conversation row as a link to /conv/<id>', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([
        session({ key: 'conv-a', kind: 'conversation', label: 'Chat A', issueId: 'PAN-9', agentId: null, conversationId: 42 }),
      ]),
    }));

    renderBanner();
    fireEvent.click(await screen.findByText('Show sessions'));

    expect(screen.getByRole('link', { name: 'Chat A · conversation · PAN-9' })).toHaveAttribute('href', '/conv/42');
  });

  it('renders an agent row as a link to its issue view', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session()]) }));

    renderBanner();
    fireEvent.click(await screen.findByText('Show sessions'));

    expect(screen.getByRole('link', { name: 'PAN-1 · work · PAN-1' })).toHaveAttribute('href', '/issues/PAN-1');
  });

  it('renders an issue-less runner as a link to its own conversation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([
        session({ key: 'sequencer-runner', kind: 'runner', label: 'sequencer-runner', issueId: null, agentId: 'sequencer-runner', conversationId: 7 }),
      ]),
    }));

    renderBanner();
    fireEvent.click(await screen.findByText('Show sessions'));

    expect(screen.getByRole('link', { name: 'sequencer-runner · runner' })).toHaveAttribute('href', '/conv/7');
  });

  it('falls back to /agents when a row has no target', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([session({ issueId: null, conversationId: null })]),
    }));

    renderBanner();
    fireEvent.click(await screen.findByText('Show sessions'));

    expect(screen.getByRole('link', { name: 'PAN-1 · work' })).toHaveAttribute('href', '/agents');
  });

  it('a plain click navigates in-app', async () => {
    window.history.pushState({}, '', '/');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session()]) }));

    renderBanner();
    fireEvent.click(await screen.findByText('Show sessions'));
    fireEvent.click(screen.getByRole('link', { name: 'PAN-1 · work · PAN-1' }));

    expect(window.location.pathname).toBe('/issues/PAN-1');
  });
});
