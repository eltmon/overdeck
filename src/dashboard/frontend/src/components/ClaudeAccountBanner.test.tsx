import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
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
    reason: 'refused',
    lastError: null,
    live: true,
    ...over,
  };
}

function status(sessions: StrandedSession[]): StrandedSessionsStatus {
  return { signedIn: true, sessions, checkedAt: '2026-12-09T20:00:00.000Z' };
}

const EMPTY_RESULT: MoveStrandedResult = { moved: [], gone: [], failed: [] };

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderBanner(variant: 'pill' | 'section' = 'pill', queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ClaudeAccountBanner variant={variant} />
    </QueryClientProvider>,
  );
}

async function openChip() {
  fireEvent.click(await screen.findByTestId('claude-account-chip'));
}

describe('ClaudeAccountBanner (ac1)', () => {
  it('renders nothing when the GET returns an empty sessions list', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([]) }));

    renderBanner();

    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(screen.queryByTestId('claude-account-chip')).toBeNull();
  });
});

describe('ClaudeAccountBanner (ac2)', () => {
  it("renders the passive count message for two stranded sessions", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([session({ key: 'a' }), session({ key: 'b', label: 'PAN-2', issueId: 'PAN-2' })]),
    }));

    renderBanner();
    await openChip();

    expect(await screen.findByText('2 sessions are blocked on the old account. Each moves the next time it is used.')).toBeInTheDocument();
  });

  it.each(['pill', 'section'] as const)('shows no Move all button, only one Move now per row (%s)', async (variant) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([session({ key: 'a' }), session({ key: 'b', label: 'PAN-2', issueId: 'PAN-2' })]),
    }));

    renderBanner(variant);
    if (variant === 'pill') await openChip();

    expect(await screen.findAllByRole('button', { name: 'Move now' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /move all/i })).toBeNull();
  });

  it('uses singular phrasing for one stranded session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session()]) }));

    renderBanner();
    await openChip();

    expect(await screen.findByText('1 session is blocked on the old account. It moves the next time it is used.')).toBeInTheDocument();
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
    await openChip();

    fireEvent.click(await screen.findByRole('button', { name: 'Move now' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/accounts/move-stranded', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: ['agent-pan-1'] }),
    }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/plan-usage/accounts/stranded');
  });
});

describe('ClaudeAccountBanner (ac4)', () => {
  it("opening the chip renders 'failed: boom' for a session with lastError", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([session({ lastError: 'boom', reason: 'move-failed', live: false })]),
    }));

    renderBanner();
    await openChip();

    expect(await screen.findByText(/failed: boom/)).toBeInTheDocument();
  });
});

describe('ClaudeAccountBanner (PAN-6360 per-row Move now)', () => {
  afterEach(() => {
    window.history.pushState({}, '', '/');
  });

  it('a row\'s Move now POSTs only that key, then refetches', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => status([session({ key: 'a' }), session({ key: 'b', label: 'PAN-2', issueId: 'PAN-2' })]) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ...EMPTY_RESULT, moved: ['b'] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => status([session({ key: 'a' })]) });
    vi.stubGlobal('fetch', fetchMock);

    renderBanner();
    await openChip();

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

  it('Move now sits beside the row link and never navigates (PAN-6359 + PAN-6360)', async () => {
    window.history.pushState({}, '', '/');
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => status([session()]) })
      .mockResolvedValue({ ok: true, status: 200, json: async () => EMPTY_RESULT }));

    renderBanner();
    await openChip();
    const moveNow = screen.getByRole('button', { name: 'Move now' });

    expect(moveNow.closest('a')).toBeNull();
    fireEvent.click(moveNow);
    expect(window.location.pathname).toBe('/');
  });
});

describe('ClaudeAccountBanner: what the operator hears after Move now', () => {
  async function moveWith(answer: () => Promise<unknown>) {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    vi.stubGlobal('fetch', vi.fn((url: string) => (url.endsWith('/move-stranded')
      ? answer()
      : Promise.resolve({ ok: true, json: async () => status([session()]) }))));
    renderBanner();
    await openChip();
    fireEvent.click(screen.getByRole('button', { name: 'Move now' }));
    // The row can be used again once the answer is in.
    await waitFor(() => expect(vi.mocked(toast.success).mock.calls.length + vi.mocked(toast.error).mock.calls.length).toBe(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move now' })).toBeEnabled());
  }

  it('says that a move is already running on a 409', async () => {
    await moveWith(async () => ({ ok: false, status: 409, json: async () => ({ error: 'A move is already running' }) }));
    expect(toast.error).toHaveBeenCalledWith('A move is already running');
  });

  it('says that the move failed when the server moved nothing', async () => {
    await moveWith(async () => ({ ok: true, status: 200, json: async () => ({ ...EMPTY_RESULT, failed: [{ key: 'agent-pan-1', error: 'boom' }] }) }));
    expect(toast.success).toHaveBeenCalledWith('Account move: 1 failed.');
  });

  it('says that the session could not be moved when the request does not arrive', async () => {
    await moveWith(async () => { throw new TypeError('fetch failed'); });
    expect(toast.error).toHaveBeenCalledWith('Could not move the session');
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
    await openChip();

    expect(screen.getByRole('link', { name: 'Chat A · conversation · PAN-9' })).toHaveAttribute('href', '/conv/42');
  });

  it('renders an agent row as a link to its issue view', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session()]) }));

    renderBanner();
    await openChip();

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
    await openChip();

    expect(screen.getByRole('link', { name: 'sequencer-runner · runner' })).toHaveAttribute('href', '/conv/7');
  });

  it('falls back to /agents when a row has no target', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([session({ issueId: null, conversationId: null })]),
    }));

    renderBanner();
    await openChip();

    expect(screen.getByRole('link', { name: 'PAN-1 · work' })).toHaveAttribute('href', '/agents');
  });

  it('a plain click navigates in-app', async () => {
    window.history.pushState({}, '', '/');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session()]) }));

    renderBanner();
    await openChip();
    fireEvent.click(screen.getByRole('link', { name: 'PAN-1 · work · PAN-1' }));

    expect(window.location.pathname).toBe('/issues/PAN-1');
  });
});

describe('ClaudeAccountBanner pill (PAN-6362)', () => {
  afterEach(() => {
    window.history.pushState({}, '', '/');
  });

  it('shows the chip only while sessions are stranded', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([session({ key: 'a' }), session({ key: 'b', label: 'PAN-2', issueId: 'PAN-2' })]),
    }));

    renderBanner();

    const chip = await screen.findByTestId('claude-account-chip');
    expect(chip.tagName).toBe('BUTTON');
    expect(chip).toHaveTextContent('Old account · 2');
    expect(chip).toHaveAttribute('aria-expanded', 'false');
    expect(chip).toHaveAttribute('title', '2 sessions are blocked on the old Claude account. Click to see them.');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([]) }));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ClaudeAccountBanner variant="pill" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(screen.queryAllByTestId('claude-account-chip')).toHaveLength(1);
  });

  it('opens a popover that lists every row as a link', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => status([
        session({ key: 'conv-a', kind: 'conversation', label: 'Chat A', issueId: null, agentId: null, conversationId: 42 }),
        session(),
      ]),
    }));

    renderBanner();
    await openChip();

    const dialog = screen.getByRole('dialog', { name: 'Sessions on the old Claude account' });
    expect(within(dialog).getByRole('link', { name: 'Chat A · conversation' })).toHaveAttribute('href', '/conv/42');
    expect(within(dialog).getByRole('link', { name: 'PAN-1 · work · PAN-1' })).toHaveAttribute('href', '/issues/PAN-1');
    expect(within(dialog).getAllByRole('button', { name: 'Move now' })).toHaveLength(2);
  });

  it('closes the popover on Escape, outside pointerdown and a row-link click', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session()]) }));

    renderBanner();

    await openChip();
    expect(screen.getByRole('dialog', { name: 'Sessions on the old Claude account' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    await openChip();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();

    await openChip();
    const agentLink = screen.getByRole('link', { name: 'PAN-1 · work · PAN-1' });
    fireEvent.click(agentLink);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it("Move now posts the row's key", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => status([session()]) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => EMPTY_RESULT })
      .mockResolvedValueOnce({ ok: true, json: async () => status([session()]) });
    vi.stubGlobal('fetch', fetchMock);

    renderBanner();
    await openChip();

    fireEvent.click(screen.getByRole('button', { name: 'Move now' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/accounts/move-stranded', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: ['agent-pan-1'] }),
    }));
  });

  it('renders no full-width banner', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session()]) }));

    const { container } = renderBanner();
    await openChip();

    expect(container.querySelector('[data-component="claude-account-banner"]')).toBeNull();
    expect(screen.queryByText('Show sessions')).toBeNull();
  });

  it('closes itself when the last session moves while the popover is open, so it does not reopen stale on the next poll', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => status([session()]) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ...EMPTY_RESULT, moved: ['agent-pan-1'] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => status([]) })
      .mockResolvedValueOnce({ ok: true, json: async () => status([session()]) });
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    renderBanner('pill', queryClient);
    await openChip();

    fireEvent.click(screen.getByRole('button', { name: 'Move now' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('claude-account-chip')).toBeNull();

    // Simulates the next 15 s poll bringing a session back, without waiting
    // for the real interval.
    await queryClient.invalidateQueries({ queryKey: ['claude-account-stranded'] });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    const chip = await screen.findByTestId('claude-account-chip');
    expect(chip).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('ClaudeAccountBanner section (PAN-6362)', () => {
  it('renders nothing while no session is stranded', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([]) }));

    renderBanner('section');

    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(screen.queryByTestId('claude-account-section')).toBeNull();
  });

  it('lists the rows as links with the move action, always expanded', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => status([session()]) }));

    renderBanner('section');

    const region = await screen.findByRole('region', { name: 'Old Claude account' });
    expect(within(region).getByRole('link', { name: 'PAN-1 · work · PAN-1' })).toHaveAttribute('href', '/issues/PAN-1');
    expect(within(region).getByRole('button', { name: 'Move now' })).toBeInTheDocument();
    expect(screen.queryByTestId('claude-account-chip')).toBeNull();
  });
});
