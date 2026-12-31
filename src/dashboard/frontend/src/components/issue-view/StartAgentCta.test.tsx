import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useResumeRecovery } from '../../lib/resumeRecovery';
import { useDashboardStore } from '../../lib/store';
import { pickupStateAnswer } from '../../test-utils/pickupStateAnswer';
import { DialogProvider } from '../DialogProvider';
import { StartAgentCta } from './StartAgentCta';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), loading: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }));
const useIssueActions = vi.fn();
const refreshDashboardState = vi.fn();

vi.mock('../IssueActionMenu/useIssueActions', () => ({ useIssueActions: (...args: unknown[]) => useIssueActions(...args) }));
vi.mock('../shared/ModelPicker', () => ({
  useAvailableModels: () => ({ groups: [], defaultModel: 'claude-sonnet-5', harnessPolicy: undefined }),
  ModelHarnessPicker: ({ onModelChange }: { onModelChange: (id: string, row?: { harness?: string }) => void }) => (
    <div>model picker<button type="button" onClick={() => onModelChange('gemini-4-argon', { harness: 'antigravity' })}>pick Gemini</button></div>
  ),
}));
vi.mock('../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: () => Promise.resolve({ 'content-type': 'application/json' }) }));
vi.mock('../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: (...args: unknown[]) => refreshDashboardState(...args) }));

/** Every request gets this answer; the read before a start says that nothing holds the issue back. */
const answerWith = (answer: (init?: RequestInit) => Response) => vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => (
  String(url).startsWith('/api/backlog/issue-state') ? pickupStateAnswer() : answer(init)));

const action = (key: string, enabled: boolean) => ({ action: { key }, enabled, isPending: false, invoke: vi.fn() });

function setState({ start = false, resume = false, paused = false, agentId = 'agent-pan-2499' } = {}) {
  useIssueActions.mockReturnValue({
    all: [action('startAgent', start), action('resumeSession', resume)],
    agent: agentId ? { id: agentId, paused } : undefined,
    issue: { project: { id: 'overdeck' } },
  });
}

function renderCta(density: 'rail' | 'cockpit' | 'console' = 'cockpit') {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><DialogProvider><StartAgentCta issueId="PAN-2499" density={density} /></DialogProvider></QueryClientProvider>);
}

beforeEach(() => {
  vi.restoreAllMocks();
  useResumeRecovery.setState({ request: null });
  useDashboardStore.setState({ issuesRaw: [{ id: '1', identifier: 'PAN-2499', title: 'Do it', labels: [], hasPlan: true }], derivedIssueStateByIssueId: {} } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  refreshDashboardState.mockResolvedValue(undefined);
  setState();
});

/** The bodies of the starts; before one, the button reads what the issue waits for (PAN-8032). */
const starts = (fetchMock: { mock: { calls: unknown[][] } }) => fetchMock.mock.calls
  .filter(([url]) => url === '/api/agents')
  .map(([, init]) => JSON.parse(String((init as RequestInit | undefined)?.body)) as Record<string, unknown>);

describe('StartAgentCta', () => {
  it.each(['rail', 'cockpit', 'console'] as const)('renders the shared start action at %s density', (density) => {
    setState({ start: true });
    const { container } = renderCta(density);
    expect(screen.getByRole('button', { name: 'Start work agent' })).toBeInTheDocument();
    expect(container.querySelector('[data-section="StartAgentCta"]')).toBeInTheDocument();
  });

  it('does not render while an agent is running', () => {
    const { container } = renderCta();
    expect(container).toBeEmptyDOMElement();
  });

  it('starts a plain stopped issue without clearGates', async () => {
    setState({ start: true });
    const fetchMock = answerWith(() => new Response('{}'));
    renderCta();
    fireEvent.click(screen.getByRole('button', { name: 'Start work agent' }));
    await waitFor(() => expect(starts(fetchMock)).toEqual([{ issueId: 'PAN-2499' }]));
    expect(fetchMock).toHaveBeenCalledWith('/api/agents', expect.objectContaining({ method: 'POST' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('opens the shared recovery dialog for the paused gate instead of an inline confirm', async () => {
    const kind = 'paused';
    setState({ start: true, paused: true });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    renderCta();
    fireEvent.click(screen.getByRole('button', { name: 'Start work agent' }));
    // No inline confirm, no fetch — the click hands the gate to the same
    // ResumableSessionDialog every other start surface uses.
    expect(useResumeRecovery.getState().request).toEqual({
      kind, agentId: 'agent-pan-2499', issueId: 'PAN-2499', retry: { url: '/api/agents', body: { issueId: 'PAN-2499' } },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('hands a 409 resumable-session block to the recovery dialog instead of showing CLI text', async () => {
    setState({ start: true });
    answerWith(() => new Response(
      JSON.stringify({
        error: "Agent agent-pan-2499 has a resumable Claude session. Use 'pan resume agent-pan-2499' to continue it, or 'pan start agent-pan-2499 --fresh' to start a new session.",
        lifecycle: { agentId: 'agent-pan-2499', canResumeSession: true },
      }),
      { status: 409 },
    ));
    renderCta();
    fireEvent.click(screen.getByRole('button', { name: 'Start work agent' }));
    await waitFor(() => expect(useResumeRecovery.getState().request).toMatchObject({ kind: 'resumable', agentId: 'agent-pan-2499', issueId: 'PAN-2499' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('resumes a resumable stopped session through the agent endpoint', async () => {
    setState({ resume: true });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    renderCta();
    fireEvent.click(screen.getByRole('button', { name: 'Resume session · PAN-2499' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-pan-2499/resume', expect.objectContaining({ method: 'POST' })));
  });

  it('identifies its issue and uses the quiet resume treatment (PAN-2975)', () => {
    setState({ resume: true });
    renderCta('rail');
    const button = screen.getByRole('button', { name: 'Resume session · PAN-2499' });
    // Compact (rail/chip/inline): badge-like chip, never a loud primary block.
    expect(button).toHaveClass('bg-info/10', 'border-info/30', 'text-info-foreground', 'text-[10px]');
    expect(button).not.toHaveClass('bg-primary');
    expect(button).toHaveAttribute('title', 'Reopens the saved session for PAN-2499 with its memory intact');
  });

  it('keeps the fuller quiet button at issue-view surfaces', () => {
    setState({ resume: true });
    renderCta('console');
    const button = screen.getByRole('button', { name: 'Resume session · PAN-2499' });
    expect(button).toHaveClass('bg-info/10', 'border-info/40', 'text-info-foreground', 'text-[12px]');
    expect(button).not.toHaveClass('bg-primary');
  });

  it('prefers resume when fresh start and resume are both enabled', async () => {
    setState({ start: true, resume: true });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    renderCta();
    fireEvent.click(screen.getByRole('button', { name: 'Resume session · PAN-2499' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-pan-2499/resume', expect.objectContaining({ method: 'POST' })));
  });

  it('says a failed start in the shared toast (PAN-8025)', async () => {
    setState({ start: true });
    answerWith(() => new Response(JSON.stringify({ error: 'Spawn failed' }), { status: 500 }));
    renderCta();
    fireEvent.click(screen.getByRole('button', { name: 'Start work agent' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining('PAN-2499 did not start: '), expect.objectContaining({ id: 'start-PAN-2499' })));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('sends the harness of the picked row, and none without a pick (PAN-7431)', async () => {
    setState({ start: true });
    const fetchMock = answerWith(() => new Response('{}'));
    renderCta();
    fireEvent.click(screen.getByRole('button', { name: 'Overrides' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Override default harness and model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start work agent' }));
    await waitFor(() => expect(starts(fetchMock)).toHaveLength(1));
    expect(starts(fetchMock)[0]).toEqual({ issueId: 'PAN-2499', model: 'claude-sonnet-5' });

    fireEvent.click(screen.getByRole('button', { name: 'pick Gemini' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start work agent' }));
    await waitFor(() => expect(starts(fetchMock)).toHaveLength(2));
    expect(starts(fetchMock)[1]).toMatchObject({ model: 'gemini-4-argon', harness: 'antigravity' });
  });

  it('"Start anyway" sends the chosen model and harness again with the acknowledgement (PAN-8025)', async () => {
    setState({ start: true });
    const fetchMock = answerWith((init) => (
      starts(fetchMock).length === 1 && init?.method === 'POST'
        ? Response.json({ requiresAcknowledgement: true, guardrails: { warnings: [{ message: 'Little memory is free' }] } }, { status: 409 })
        : Response.json({ success: true })));
    renderCta();
    fireEvent.click(screen.getByRole('button', { name: 'Overrides' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Override default harness and model' }));
    fireEvent.click(screen.getByRole('button', { name: 'pick Gemini' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start work agent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start anyway' }));
    await waitFor(() => expect(starts(fetchMock)).toHaveLength(2));
    const chosen = { issueId: 'PAN-2499', model: 'gemini-4-argon', harness: 'antigravity' };
    expect(starts(fetchMock)).toEqual([chosen, { ...chosen, guardrailAcknowledged: true }]);
  });

  it('preserves the cockpit model and harness override panel', () => {
    setState({ start: true });
    renderCta();
    fireEvent.click(screen.getByRole('button', { name: 'Overrides' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Override default harness and model' }));
    expect(screen.getByText('model picker')).toBeInTheDocument();
  });

  it.each([
    ['chip', '▶ Start · PAN-2499'],
    ['inline', 'Start · PAN-2499'],
  ] as const)('renders the %s adoption without the override panel', (surface, label) => {
    setState({ start: true });
    const queryClient = new QueryClient();
    render(<QueryClientProvider client={queryClient}><DialogProvider><StartAgentCta issueId="PAN-2499" density="rail" surface={surface} /></DialogProvider></QueryClientProvider>);
    expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Overrides' })).not.toBeInTheDocument();
  });

  it('renders start as a text-primary quiet link on compact surfaces (style-guide card-footer rule)', () => {
    setState({ start: true });
    const queryClient = new QueryClient();
    render(<QueryClientProvider client={queryClient}><DialogProvider><StartAgentCta issueId="PAN-2499" density="rail" surface="chip" /></DialogProvider></QueryClientProvider>);
    const button = screen.getByRole('button', { name: '▶ Start · PAN-2499' });
    expect(button).toHaveClass('text-primary');
    expect(button).not.toHaveClass('bg-primary');
  });
});
