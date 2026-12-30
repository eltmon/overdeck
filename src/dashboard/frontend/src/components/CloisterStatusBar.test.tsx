import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloisterStatusBar } from './CloisterStatusBar';

const toastSuccess = vi.fn();
const toastError = vi.fn();
const toastWarning = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    success: (m: string) => toastSuccess(m),
    error: (m: string) => toastError(m),
    warning: (m: string) => toastWarning(m),
  },
}));

const CLOISTER_STATUS = {
  running: true,
  lastCheck: '2026-05-16T00:00:00.000Z',
  summary: { active: 0, stale: 0, warning: 0, stuck: 0, total: 0 },
  agentsNeedingAttention: [],
};

function renderStatusBar() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <CloisterStatusBar />
    </QueryClientProvider>,
  );
}

function mockFetch({ emergencyStop }: {
  emergencyStop?: Response | Error;
} = {}) {
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = input.toString();
    if (url === '/api/cloister/emergency-stop') {
      if (emergencyStop instanceof Error) throw emergencyStop;
      return emergencyStop ?? new Response(JSON.stringify({ killedAgents: ['agent-pan-1', 'agent-pan-2'] }), { status: 200 });
    }
    if (url === '/api/cloister/status') {
      return new Response(JSON.stringify(CLOISTER_STATUS), { status: 200 });
    }
    if (url === '/api/specialists') {
      return new Response(JSON.stringify({ projects: [] }), { status: 200 });
    }
    if (url === '/api/conversations?linked=0') {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  });
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CloisterStatusBar controls', () => {
  it('no longer renders a TTS badge or polls TTS health (moved to the top-bar control, PAN-6650)', async () => {
    mockFetch();
    renderStatusBar();

    await screen.findByTitle('Restart sessions');
    expect(screen.queryByTestId('tts-health-badge')).not.toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalledWith('/api/tts/health');
  });

  it('uses the shared restart popover and returns focus after Escape', async () => {
    mockFetch();
    renderStatusBar();

    const trigger = await screen.findByTitle('Restart sessions');
    fireEvent.click(trigger);

    const popover = screen.getByRole('dialog', { name: 'Restart sessions' });
    expect(popover).toHaveClass('bg-popover', 'shadow-floating', 'border-border');
    expect(screen.getByRole('checkbox', { name: /Conversations/i })).toHaveFocus();

    fireEvent.keyDown(popover, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Restart sessions' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('marks the restart-config modal as a dialog so the health popover stays open under it (PAN-5292 E-D6)', async () => {
    mockFetch();
    renderStatusBar();

    fireEvent.click(await screen.findByTitle('Restart agents with current config'));

    const modal = screen.getByRole('dialog', { name: 'Restart agents with current config' });
    expect(modal).toHaveAttribute('aria-modal', 'true');
    expect(document.querySelector('[data-component="modal-scrim"]')).toContainElement(modal);
  });
});

describe('CloisterStatusBar local conversations cache (PAN-6446)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps ?linked=0 under its own key and fetches it only while the restart popover is open', async () => {
    vi.useFakeTimers();
    const linkedConv = { name: 'linked-conv', machineId: 'peer', sessionAlive: true };
    const localConv = { name: 'local-conv', sessionAlive: true };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/cloister/status') return new Response(JSON.stringify(CLOISTER_STATUS), { status: 200 });
      if (url === '/api/specialists') return new Response(JSON.stringify({ projects: [] }), { status: 200 });
      if (url === '/api/conversations?linked=0') return new Response(JSON.stringify([localConv]), { status: 200 });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    queryClient.setQueryData(['conversations'], [linkedConv]);

    render(
      <QueryClientProvider client={queryClient}>
        <CloisterStatusBar />
      </QueryClientProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    const localCalls = () => fetchMock.mock.calls.filter(([input]) => input.toString() === '/api/conversations?linked=0');
    expect(queryClient.getQueryData(['conversations'])).toEqual([linkedConv]);
    expect(localCalls()).toHaveLength(0);

    fireEvent.click(screen.getByTitle('Restart sessions'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(localCalls()).toHaveLength(1);
    expect(queryClient.getQueryData(['conversations', 'local'])).toEqual([localConv]);
    expect(queryClient.getQueryData(['conversations'])).toEqual([linkedConv]);
  });
});

describe('CloisterStatusBar emergency stop', () => {
  beforeEach(() => {
    toastSuccess.mockClear();
    toastError.mockClear();
    toastWarning.mockClear();
  });

  async function fireStop() {
    fireEvent.click(await screen.findByTitle(/Emergency stop — kill all agents/));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
  }

  it('toasts the kill count and closes the confirm when every agent is confirmed stopped', async () => {
    mockFetch();
    renderStatusBar();

    await fireStop();

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(expect.stringContaining('killed 2 agents')));
    expect(global.fetch).toHaveBeenCalledWith('/api/cloister/emergency-stop', { method: 'POST' });
    expect(toastWarning).not.toHaveBeenCalled();
    expect(screen.queryByText('Kill all?')).not.toBeInTheDocument();
  });

  it('#4109: warns, naming the agents it could not confirm stopped', async () => {
    mockFetch({
      emergencyStop: new Response(
        JSON.stringify({ killedAgents: ['agent-pan-1'], unconfirmedAgents: ['agent-pan-2', 'agent-pan-3'] }),
        { status: 200 },
      ),
    });
    renderStatusBar();

    await fireStop();

    await waitFor(() => expect(toastWarning).toHaveBeenCalledWith(
      expect.stringContaining('stopped 1; 2 could not be confirmed stopped: agent-pan-2, agent-pan-3'),
    ));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('toasts an error and keeps the confirm open when the request fails', async () => {
    mockFetch({ emergencyStop: new Response('boom', { status: 500 }) });
    renderStatusBar();

    await fireStop();

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Emergency stop request failed'));
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastWarning).not.toHaveBeenCalled();
    expect(screen.getByText('Kill all?')).toBeInTheDocument();
  });
});

describe('CloisterStatusBar restart with current config (PAN-7972)', () => {
  const ITEMS = ['agent-pan-1', 'agent-pan-2'].map((agentId) => ({
    agentId,
    issueId: agentId.replace('agent-', '').toUpperCase(),
    currentModel: 'claude-old',
    currentHarness: 'claude-code',
    newModel: 'claude-new',
    newHarness: 'claude-code',
    changed: true,
    paused: false,
    troubled: false,
    status: 'running',
  }));

  function mockRestart(results: Array<{ id: string; status: string; error?: string }>) {
    mockFetch();
    const base = global.fetch;
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input.toString() !== '/api/agents/restart-with-current-config') return base(input, init);
      const body = init?.method === 'POST' ? { success: true, results } : { success: true, items: ITEMS };
      return new Response(JSON.stringify(body), { status: 200 });
    });
  }

  const dialogName = { name: 'Restart agents with current config' };

  async function restartBoth() {
    fireEvent.click(await screen.findByTitle('Restart agents with current config'));
    for (const box of await screen.findAllByRole('checkbox', { name: /PAN-/ })) fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Restart (2)' }));
  }

  it('keeps the restart dialog open and names the agents that were not restarted', async () => {
    mockRestart([
      { id: 'agent-pan-1', status: 'error', error: 'pane spawn failed' },
      { id: 'agent-pan-2', status: 'skipped' },
    ]);
    renderStatusBar();

    await restartBoth();

    expect(await screen.findByText('agent-pan-1 was not restarted: pane spawn failed')).toBeInTheDocument();
    expect(screen.getByText('agent-pan-2 was not restarted: skipped')).toBeInTheDocument();
    expect(screen.getByRole('dialog', dialogName)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restart (0)' })).toBeDisabled();
  });

  it('closes the restart dialog when every agent restarted', async () => {
    toastError.mockClear();
    mockRestart([
      { id: 'agent-pan-1', status: 'restarted' },
      { id: 'agent-pan-2', status: 'restarted' },
    ]);
    renderStatusBar();

    await restartBoth();

    await waitFor(() => expect(screen.queryByRole('dialog', dialogName)).not.toBeInTheDocument());
    expect(toastError).not.toHaveBeenCalled();
  });

  /** Like mockRestart, but the restart POST answers only when the test says so. */
  function holdRestart() {
    mockRestart([]);
    const base = global.fetch;
    const posts: Array<(response: Response) => void> = [];
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'POST') return base(input, init);
      return new Promise<Response>((resolve) => { posts.push(resolve); });
    });
    return {
      posts,
      answer: (response: Response) => act(async () => { posts[0]!(response); }),
    };
  }

  const failedBatch = () => new Response(JSON.stringify({
    success: true,
    results: [{ id: 'agent-pan-1', status: 'error', error: 'pane spawn failed' }],
  }), { status: 200 });

  async function restartBothAndClose() {
    await restartBoth();
    await screen.findByRole('button', { name: 'Restarting...' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  }

  it('keeps a running batch locked when the dialog is opened again', async () => {
    const restart = holdRestart();
    renderStatusBar();
    await restartBothAndClose();

    fireEvent.click(screen.getByTitle('Restart agents with current config'));

    const button = screen.getByRole('button', { name: 'Restarting...' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(restart.posts).toHaveLength(1);

    await restart.answer(failedBatch());
    expect(await screen.findByText('agent-pan-1 was not restarted: pane spawn failed')).toBeInTheDocument();
  });

  it('opens the dialog again when a batch behind a closed dialog did not restart every agent', async () => {
    const restart = holdRestart();
    renderStatusBar();
    await restartBothAndClose();

    await restart.answer(failedBatch());

    expect(await screen.findByText('agent-pan-1 was not restarted: pane spawn failed')).toBeInTheDocument();
    expect(screen.getByRole('dialog', dialogName)).toBeInTheDocument();
  });

  it('opens the dialog again when the request behind a closed dialog fails', async () => {
    const restart = holdRestart();
    renderStatusBar();
    await restartBothAndClose();

    await restart.answer(new Response('boom', { status: 500, statusText: 'Internal Server Error' }));

    expect(await screen.findByText('Restart failed: Internal Server Error')).toBeInTheDocument();
    expect(screen.getByRole('dialog', dialogName)).toBeInTheDocument();
  });

  // The status bar lives in the top-bar health menu, which unmounts it when the menu closes.
  it('toasts the agents not restarted when the health menu closed while the batch ran', async () => {
    toastError.mockClear();
    const restart = holdRestart();
    const view = renderStatusBar();
    await restartBothAndClose();
    view.unmount();

    await restart.answer(failedBatch());

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Not restarted: agent-pan-1'));
  });

  it('toasts a failed request when the health menu closed while the batch ran', async () => {
    toastError.mockClear();
    const restart = holdRestart();
    const view = renderStatusBar();
    await restartBothAndClose();
    view.unmount();

    await restart.answer(new Response('boom', { status: 500, statusText: 'Internal Server Error' }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Restart failed: Internal Server Error'));
  });

  it('shows no old failure when the dialog opens again', async () => {
    mockRestart([
      { id: 'agent-pan-1', status: 'restarted' },
      { id: 'agent-pan-2', status: 'error', error: 'pane spawn failed' },
    ]);
    renderStatusBar();
    await restartBoth();
    await screen.findByText('agent-pan-2 was not restarted: pane spawn failed');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByTitle('Restart agents with current config'));

    expect(screen.getByRole('dialog', dialogName)).toBeInTheDocument();
    expect(screen.queryByText(/was not restarted/)).not.toBeInTheDocument();
  });
});
