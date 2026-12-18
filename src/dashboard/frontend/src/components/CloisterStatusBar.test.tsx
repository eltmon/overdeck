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
