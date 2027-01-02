/**
 * Tests for PAN-503: PlanDialog must continue rendering XTerminal (not ActivityView)
 * for live planning sessions. This guards against regressions from the
 * TerminalPanel/AgentOutputPanel changes that route planning agents to ActivityView.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Issue } from '../types';
import { PlanDialog } from './PlanDialog';

// Lightweight mocks for heavy child components
vi.mock('./XTerminal', () => ({
  XTerminal: ({ sessionName }: { sessionName: string }) => (
    <div data-testid="xterm" data-session={sessionName} />
  ),
}));

vi.mock('./CommandDeck/ActivityView', () => ({
  ActivityView: ({ issueId }: { issueId: string }) => (
    <div data-testid="activity-view" data-issue={issueId} />
  ),
}));

vi.mock('./TasksPanel', () => ({
  TasksPanel: () => <div data-testid="tasks-tasks-panel" />,
}));

vi.mock('./PlanSetupScreen', () => ({
  PlanSetupScreen: () => <div data-testid="plan-setup-screen" />,
}));

vi.mock('./DialogProvider', () => ({
  useConfirm: () => vi.fn().mockResolvedValue(true),
}));

vi.mock('../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
vi.mock('../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

vi.mock('react-rnd', () => ({
  Rnd: ({ children, size, position, minWidth, minHeight }: {
    children: React.ReactNode;
    size: { width: number; height: number };
    position: { x: number; y: number };
    minWidth: number;
    minHeight: number;
  }) => (
    <div data-testid="rnd" style={{ ...size, minWidth, minHeight, left: position.x, top: position.y }}>
      {children}
    </div>
  ),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
}));

const MOCK_ISSUE: Issue = {
  id: 'issue-pan-503',
  identifier: 'PAN-503',
  title: 'Planning agent: ActivityView in detail pane',
  description: '',
  status: 'In Planning',
  priority: 2,
  labels: [],
  url: 'https://github.com/test/test/issues/503',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  source: 'github',
};

function makeFetchMock(sessionName = 'planning-pan-503', active = true, harness?: string, availableModels: Record<string, unknown[]> = {}) {
  return vi.fn((url: string | URL | Request) => {
    const urlStr = url.toString();
    if (urlStr.includes('/api/planning/') && urlStr.includes('/status')) {
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            active,
            sessionName,
            hasPromptFile: true,
            hasStateFile: false,
            hasCompletionMarker: false,
          }),
      } as Response);
    }
    if (urlStr.includes('/api/settings/available-models')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(availableModels),
      } as Response);
    }
    if (urlStr.includes('/api/settings')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          workhorses: { expensive: 'claude-opus-4-7' },
          roles: { plan: { model: 'workhorse:expensive', harness } },
        }),
      } as Response);
    }
    if (urlStr.includes('/api/issues/') && urlStr.includes('/start-planning')) {
      return Promise.resolve(new Response('data: {"type":"started"}\n\ndata: {"type":"complete","sessionName":"planning-pan-503"}\n\n'));
    }
    // Any other fetch → 404
    return Promise.resolve({ ok: false, json: () => Promise.resolve({}) } as Response);
  });
}

function renderPlanDialog(isOpen = true, issue: Issue = MOCK_ISSUE, onClose = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <PlanDialog
        issue={issue}
        isOpen={isOpen}
        onClose={onClose}
        onComplete={vi.fn()}
      />
    </QueryClientProvider>
  );
}

const PLAN_AND_BUILD = 'Plan it, then build it by itself';
const PLAN_ONLY = 'Plan it only. I look at the plan first';
const PLAN_WITH_ME = 'Plan it with me. It will ask me questions';

async function choose(name: string) {
  fireEvent.click(await screen.findByRole('button', { name }));
}

function startPlanningBody(fetchMock: ReturnType<typeof makeFetchMock>) {
  const startCall = fetchMock.mock.calls.find(([url]) => url.toString().includes('/start-planning'));
  expect(startCall).toBeTruthy();
  return JSON.parse((startCall?.[1] as RequestInit).body as string) as Record<string, unknown>;
}

describe('PlanDialog — XTerminal rendering', () => {
  beforeEach(() => {
    global.fetch = makeFetchMock() as unknown as typeof fetch;
  });

  it('renders XTerminal when planning session is active', async () => {
    renderPlanDialog();

    await waitFor(() => {
      expect(screen.getByTestId('xterm')).toBeInTheDocument();
    });
  });

  it('shows the planning session name in XTerminal', async () => {
    renderPlanDialog();

    await waitFor(() => {
      const xterm = screen.getByTestId('xterm');
      expect(xterm).toHaveAttribute('data-session', 'planning-pan-503');
    });
  });

  it('does NOT render ActivityView during an active planning session', async () => {
    renderPlanDialog();

    await waitFor(() => {
      expect(screen.getByTestId('xterm')).toBeInTheDocument();
    });

    expect(screen.queryByTestId('activity-view')).not.toBeInTheDocument();
  });

  it.each([
    [PLAN_AND_BUILD, { auto: true, autoStart: true }, true],
    [PLAN_ONLY, { auto: true, autoStart: false }, true],
    [PLAN_WITH_ME, { auto: false, autoStart: false }, false],
  ])('"%s" sends its request (PAN-8025)', async (name, body, closes) => {
    const fetchMock = makeFetchMock('planning-pan-503', false);
    global.fetch = fetchMock as unknown as typeof fetch;
    const onClose = vi.fn();

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' }, onClose);
    await choose(name);

    await waitFor(() => expect(startPlanningBody(fetchMock)).toMatchObject(body));
    expect(onClose).toHaveBeenCalledTimes(closes ? 1 : 0);
    if (!closes) expect(await screen.findByTestId('xterm')).toBeInTheDocument();
  });

  it('keeps the rest under More options, closed', async () => {
    global.fetch = makeFetchMock('planning-pan-503', false) as unknown as typeof fetch;

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' });

    const options = (await screen.findByText('More options')).closest('details')!;
    expect(options).not.toHaveAttribute('open');
    for (const label of [/Stay and watch/, /After planning with me/, /Shadow Engineering/, /Start Docker containers/, 'Local', 'Remote (Fly.io)']) {
      expect(options).toContainElement(screen.getByLabelText(label));
    }
  });

  it('stays open for a planner that works by itself when asked to', async () => {
    const fetchMock = makeFetchMock('planning-pan-503', false);
    global.fetch = fetchMock as unknown as typeof fetch;
    const onClose = vi.fn();

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' }, onClose);
    fireEvent.click(await screen.findByLabelText(/Stay and watch/));
    await choose(PLAN_ONLY);

    expect(await screen.findByTestId('xterm')).toBeInTheDocument();
    expect(startPlanningBody(fetchMock)).toMatchObject({ auto: true, autoStart: false });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('starts work after planning together when the box is checked', async () => {
    const fetchMock = makeFetchMock('planning-pan-503', false);
    global.fetch = fetchMock as unknown as typeof fetch;

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' });
    fireEvent.click(await screen.findByLabelText(/After planning with me/));
    await choose(PLAN_WITH_ME);

    await waitFor(() => expect(startPlanningBody(fetchMock)).toMatchObject({ auto: false, autoStart: true }));
  });

  it('an issue in planning offers the same three choices, and Abort Planning', async () => {
    global.fetch = makeFetchMock('planning-pan-503', false) as unknown as typeof fetch;

    renderPlanDialog();

    for (const name of [PLAN_AND_BUILD, PLAN_ONLY, PLAN_WITH_ME, 'Abort Planning']) {
      expect(await screen.findByRole('button', { name })).toBeInTheDocument();
    }
  });

  it.each(['muse', 'kimi-code'])('uses the configured %s planning harness', async harness => {
    const fetchMock = makeFetchMock('planning-pan-503', false, harness);
    global.fetch = fetchMock as unknown as typeof fetch;

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' });
    await choose(PLAN_AND_BUILD);

    await waitFor(() => expect(startPlanningBody(fetchMock)).toMatchObject({ harness }));
  });

  it('names no harness without a pick and without a role harness (PAN-7431)', async () => {
    const fetchMock = makeFetchMock('planning-pan-503', false);
    global.fetch = fetchMock as unknown as typeof fetch;

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' });
    await choose(PLAN_AND_BUILD);

    await waitFor(() => expect(startPlanningBody(fetchMock)).toMatchObject({ auto: true }));
    expect(startPlanningBody(fetchMock)).not.toHaveProperty('harness');
  });

  it('sends Antigravity with a picked Gemini row, over the role harness (PAN-7431)', async () => {
    const fetchMock = makeFetchMock('planning-pan-503', false, 'claude-code', {
      google: [{ id: 'gemini-4-argon', name: 'Gemini 4 Argon — Antigravity', costPer1MTokens: 10, harness: 'antigravity' }],
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' });
    fireEvent.click(await screen.findByRole('button', { name: /claude-opus-4-7/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Gemini 4 Argon — Antigravity/ }));
    await choose(PLAN_AND_BUILD);

    await waitFor(() => expect(startPlanningBody(fetchMock)).toMatchObject({ model: 'gemini-4-argon', harness: 'antigravity' }));
  });

  it('shows the plan role model from settings as the default model', async () => {
    global.fetch = makeFetchMock('planning-pan-503', false) as unknown as typeof fetch;

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' });

    expect(
      await screen.findByText('Settings default (claude-opus-4-7)'),
    ).toBeInTheDocument();
  });

  it('sends effort: high by default without the operator touching the picker', async () => {
    const fetchMock = makeFetchMock('planning-pan-503', false);
    global.fetch = fetchMock as unknown as typeof fetch;

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' });
    await choose(PLAN_AND_BUILD);

    await waitFor(() => expect(startPlanningBody(fetchMock)).toMatchObject({ effort: 'high' }));
  });

  it('renders five effort buttons and sends effort: max when max is selected', async () => {
    const fetchMock = makeFetchMock('planning-pan-503', false);
    global.fetch = fetchMock as unknown as typeof fetch;

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' });

    for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(await screen.findByRole('button', { name: level })).toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole('button', { name: 'max' }));
    await choose(PLAN_AND_BUILD);

    await waitFor(() => expect(startPlanningBody(fetchMock)).toMatchObject({ effort: 'max' }));
  });
});

describe('PlanDialog: the short wait after the setup', () => {
  const another = (isOpen: boolean, identifier: string) => (
    <QueryClientProvider client={new QueryClient()}>
      <PlanDialog issue={{ ...MOCK_ISSUE, identifier, status: 'Todo' }} isOpen={isOpen} onClose={vi.fn()} onComplete={vi.fn()} />
    </QueryClientProvider>
  );
  it.each([
    ['is gone', ({ unmount }: ReturnType<typeof renderPlanDialog>) => unmount()],
    ['is closed', ({ rerender }: ReturnType<typeof renderPlanDialog>) => rerender(another(false, MOCK_ISSUE.identifier))],
    ['shows another issue', ({ rerender }: ReturnType<typeof renderPlanDialog>) => rerender(another(true, 'PAN-504'))],
  ])('ends when the window %s', async (_when, leave) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: false });
    const start = vi.spyOn(globalThis, 'setTimeout');
    const end = vi.spyOn(globalThis, 'clearTimeout');
    try {
      global.fetch = makeFetchMock('planning-pan-503', false) as unknown as typeof fetch;
      const shown = renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' });
      await vi.waitFor(() => fireEvent.click(screen.getByRole('button', { name: PLAN_WITH_ME })));
      const wait = () => start.mock.calls.findIndex(([, ms]) => ms === 600);
      await vi.waitFor(() => expect(wait()).toBeGreaterThanOrEqual(0));
      const timer = start.mock.results[wait()]!.value;
      leave(shown);
      expect(end).toHaveBeenCalledWith(timer);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});

describe('PlanDialog — portal (PAN-6321)', () => {
  beforeEach(() => {
    global.fetch = makeFetchMock() as unknown as typeof fetch;
  });

  it('fits a phone viewport and restores the desktop size after resizing', async () => {
    try {
      vi.stubGlobal('innerWidth', 390);
      vi.stubGlobal('innerHeight', 640);
      renderPlanDialog();
      await screen.findByTestId('xterm');
      const panel = screen.getByTestId('rnd');
      expect(panel).toHaveStyle({ width: '390px', minWidth: '390px', height: '640px', left: '0px', top: '0px' });
      vi.stubGlobal('innerWidth', 1280);
      vi.stubGlobal('innerHeight', 800);
      fireEvent(window, new Event('resize'));
      expect(panel).toHaveStyle({ width: '900px', height: '720px', left: '190px', top: '40px' });
      vi.stubGlobal('innerWidth', 640);
      vi.stubGlobal('innerHeight', 360);
      fireEvent(window, new Event('resize'));
      expect(panel).toHaveStyle({ width: '640px', height: '360px', minHeight: '360px', left: '0px', top: '0px' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders the overlay on document.body even inside a transformed ancestor', async () => {
    const container = document.createElement('div');
    container.style.transform = 'scale(1)';
    document.body.appendChild(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <PlanDialog issue={MOCK_ISSUE} isOpen={true} onClose={vi.fn()} onComplete={vi.fn()} />
      </QueryClientProvider>,
      { container },
    );

    const overlay = await screen.findByTestId('plan-dialog-overlay');
    expect(overlay.parentElement).toBe(document.body);
    expect(container.contains(overlay)).toBe(false);

    document.body.removeChild(container);
  });

  it('gives the overlay z-[100] instead of z-50', async () => {
    renderPlanDialog();

    const overlay = await screen.findByTestId('plan-dialog-overlay');
    expect(overlay.className).toContain('z-[100]');
    expect(overlay.className).not.toContain('z-50');
  });

  it('renders the minimized pill on document.body with z-[100] after clicking the backdrop', async () => {
    renderPlanDialog();

    const overlay = await screen.findByTestId('plan-dialog-overlay');
    fireEvent.click(overlay.firstElementChild as Element);

    const pill = await screen.findByTestId('plan-dialog-minimized');
    expect(pill.parentElement).toBe(document.body);
    expect(pill.className).toContain('z-[100]');
  });

  it('renders neither testid when isOpen is false', () => {
    renderPlanDialog(false);

    expect(screen.queryByTestId('plan-dialog-overlay')).not.toBeInTheDocument();
    expect(screen.queryByTestId('plan-dialog-minimized')).not.toBeInTheDocument();
  });
});

describe('PlanDialog — readable purple buttons (PAN-6328)', () => {
  function expectTintedReviewButton(button: HTMLElement) {
    const classes = button.className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining([
      'border', 'badge-bg-signal-review', 'badge-border-signal-review',
      'hover:border-signal-review', 'text-signal-review-foreground',
    ]));
    expect(classes.filter((c) => /^(hover:)?bg-signal-[a-z-]+(\/\d+)?$/.test(c))).toEqual([]);
  }

  function makeFailingStartPlanningFetchMock(sessionName = 'planning-pan-503', active = false) {
    const base = makeFetchMock(sessionName, active);
    return vi.fn((url: string | URL | Request, init?: RequestInit) => {
      const urlStr = url.toString();
      if (urlStr.includes('/api/issues/') && urlStr.includes('/start-planning')) {
        return Promise.resolve({
          ok: false,
          status: 500,
          json: () => Promise.resolve({ error: 'boom' }),
        } as unknown as Response);
      }
      return base(url, init);
    });
  }

  it('Retry has the tint classes and sends the same request again, with the reason above it (PAN-8025)', async () => {
    const fetchMock = makeFailingStartPlanningFetchMock();
    global.fetch = fetchMock as unknown as typeof fetch;

    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' });
    fireEvent.click(await screen.findByLabelText(/Stay and watch/));
    fireEvent.click(await screen.findByRole('button', { name: PLAN_AND_BUILD }));

    const retry = await screen.findByRole('button', { name: /^Retry$/ });
    expectTintedReviewButton(retry);
    expect(screen.getByText('boom')).toBeInTheDocument();
    fireEvent.click(retry);
    const bodies = () => fetchMock.mock.calls.filter(([url]) => url.toString().includes('/start-planning')).map(([, init]) => JSON.parse(String(init?.body)));
    await waitFor(() => expect(bodies()).toHaveLength(2));
    expect(bodies()[0]).toMatchObject({ auto: true, autoStart: true });
    expect(bodies()[1]).toEqual(bodies()[0]);
  });
});

describe('PlanDialog: Escape (PAN-8025)', () => {
  /** Presses Escape as the drawer behind the window sees it, and says whether it was handled by then. */
  const pressEscape = () => {
    let handled = false;
    const drawer = (event: KeyboardEvent) => { handled = event.defaultPrevented; };
    window.addEventListener('keydown', drawer);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    window.removeEventListener('keydown', drawer);
    return handled;
  };

  it('closes the question and leaves what is behind it open', async () => {
    global.fetch = makeFetchMock('planning-pan-503', false) as unknown as typeof fetch;
    const onClose = vi.fn();
    renderPlanDialog(true, { ...MOCK_ISSUE, status: 'Todo' }, onClose);
    await screen.findByText('How do you want to plan PAN-503?');
    expect(pressEscape()).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('puts a planner that runs aside and does not stop it; the next Escape is not for the window', async () => {
    const fetchMock = makeFetchMock();
    global.fetch = fetchMock as unknown as typeof fetch;
    const onClose = vi.fn();
    renderPlanDialog(true, MOCK_ISSUE, onClose);
    await screen.findByTestId('xterm');
    expect(pressEscape()).toBe(true);
    expect(await screen.findByTestId('plan-dialog-minimized')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.filter(([url]) => /stop-planning|abort-planning|complete-planning/.test(String(url)))).toEqual([]);
    expect(pressEscape()).toBe(false);
  });
});

describe('PlanDialog: planning is finished (PAN-8473)', () => {
  function statusFetchMock(status: Record<string, unknown>) {
    const base = makeFetchMock();
    return vi.fn((url: string | URL | Request) => {
      if (!url.toString().includes('/api/planning/PAN-503/status')) return base(url);
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ sessionName: 'planning-pan-503', hasCompletionMarker: false, ...status }),
      } as Response);
    });
  }

  it('says that planning is finished and offers Close', async () => {
    global.fetch = statusFetchMock({ active: true, finished: true }) as unknown as typeof fetch;
    const onClose = vi.fn();
    renderPlanDialog(true, MOCK_ISSUE, onClose);

    expect(await screen.findByText('Planning finished')).toBeInTheDocument();
    expect(screen.getByText('Planning is finished. The plan is saved with the issue.')).toBeInTheDocument();
    expect(screen.queryByText('Planning Active')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
    expect(screen.getByTestId('xterm')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tasks' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the steps when the planner is gone', async () => {
    // The window found a planner that runs; the next read says that it handed in and is gone.
    let reads = 0;
    const base = makeFetchMock();
    global.fetch = vi.fn((url: string | URL | Request) => {
      if (!url.toString().includes('/api/planning/PAN-503/status')) return base(url);
      reads += 1;
      const first = reads === 1;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ sessionName: 'planning-pan-503', active: first, finished: !first }),
      } as Response);
    }) as unknown as typeof fetch;
    renderPlanDialog();

    expect(await screen.findByTestId('tasks-tasks-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('xterm')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Tasks|Terminal/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('says nothing when the status cannot be read', async () => {
    const base = makeFetchMock();
    let reads = 0;
    const fetchMock = vi.fn((url: string | URL | Request) => {
      if (!url.toString().includes('/api/planning/PAN-503/status')) return base(url);
      reads += 1;
      if (reads === 1) return base(url);
      return Promise.resolve({ ok: false, json: () => Promise.resolve({ finished: true }) } as Response);
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderPlanDialog();

    expect(await screen.findByTestId('xterm')).toBeInTheDocument();
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    expect(screen.getByText('Planning Active')).toBeInTheDocument();
    expect(screen.queryByText('Planning finished')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Stop/ }).length).toBeGreaterThan(0);
  });

  it('says Finished in the small bar', async () => {
    global.fetch = statusFetchMock({ active: true, finished: true }) as unknown as typeof fetch;
    renderPlanDialog();
    await screen.findByText('Planning finished');

    fireEvent.keyDown(document.body, { key: 'Escape' });

    const bar = await screen.findByTestId('plan-dialog-minimized');
    expect(bar).toHaveTextContent('Finished');
    expect(bar.querySelector('.animate-pulse')).toBeNull();
  });
});
