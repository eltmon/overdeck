/** PAN-6033 WI-10b — Ready when you are: three subgroups, one button each, Show more. */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithStarts as render } from './__tests__/renderWithStarts';
import { blankPlaces, d } from './__tests__/sheetFixtures';
import { pickupStateAnswer } from '../../../test-utils/pickupStateAnswer';
import { usePlanDialog } from '../../../lib/planDialogStore';
import { useDashboardStore } from '../../../lib/store';
import { HomeReadySection } from './HomeReadySection';

vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  fetchMock.mockReset();
  useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE, issuesRaw: ['PAN-2', 'PAN-3'].map((id) => ({ identifier: id, hasPlan: true })) } as never);
  usePlanDialog.setState({ planDialogIssue: null });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('HomeReadySection', () => {
  it('renders the three subgroups, the plans subgroup limited to three rows', () => {
    render(
      <HomeReadySection
        ready={[d('PAN-1', { prUrl: 'https://example.com/pr/1' })]}
        readyToStart={[d('PAN-2'), d('PAN-3'), d('PAN-4'), d('PAN-6')]}
        filed={[d('PAN-5', { issue: { createdAt: new Date().toISOString() } })]}
        onOpenIssue={vi.fn()}
      />,
    );
    expect(screen.getByText('Ready to merge')).toBeInTheDocument();
    expect(screen.getByText('Just filed')).toBeInTheDocument();
    const plans = screen.getByTestId('home-ready-to-start');
    expect(within(plans).getByText('Plan is written')).toBeInTheDocument();
    expect(within(plans).getAllByRole('button', { name: 'Start work' })).toHaveLength(3);
    expect(within(plans).getByRole('button', { name: 'Show 1 more' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'See the changes' })).toBeNull();
    expect(screen.getByText(/filed 1m ago/)).toBeInTheDocument();
    // PAN-8037: S presses these; no key merges.
    const keys = Array.from(document.querySelectorAll('button[data-key="start"]'), (button) => button.textContent);
    expect(keys).toEqual(['Start work', 'Start work', 'Start work', 'Plan and start…']);
    expect(screen.getByRole('button', { name: 'Merge to main' })).not.toHaveAttribute('data-key');
  });

  it('Merge asks first and sends one request after the confirmation (PAN-8025)', async () => {
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    render(<HomeReadySection ready={[d('PAN-1')]} readyToStart={[]} filed={[]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge to main' }));
    const question = await screen.findByRole('alertdialog', { name: 'Merge PAN-1 to main?' });
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Merge to main' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge to main' }));
    await waitFor(() => expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/issues/PAN-1/merge']));
  });

  it('a pending start blocks its own row only, and a refusal shows there (PAN-7978)', async () => {
    let refuse: (response: Response) => void = () => {};
    let sayWhyItWaits: (response: Response) => void = () => {};
    fetchMock.mockImplementation((url) => new Promise((resolve) => {
      if (url === '/api/agents') refuse = resolve;
      else sayWhyItWaits = resolve;
    }));
    render(<HomeReadySection ready={[]} readyToStart={['PAN-2', 'PAN-3'].map((id) => d(id, { issue: { hasPlan: true } }))} filed={[]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Start work' })[0]!);
    expect(await screen.findByRole('button', { name: 'Starting…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Start work' })).toBeEnabled();
    // Pending already while it reads what the issue waits for (PAN-8032).
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/backlog/issue-state?issueId=PAN-2']);
    await act(async () => { sayWhyItWaits(pickupStateAnswer()); });
    expect(screen.getByRole('button', { name: 'Starting…' })).toBeDisabled();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agents', expect.objectContaining({ body: JSON.stringify({ issueId: 'PAN-2' }) })));
    await act(async () => { refuse(Response.json({ error: 'Workspace creation failed' }, { status: 500 })); });
    expect(await screen.findByRole('alert')).toHaveTextContent('The start failed: Overdeck could not prepare the code.');
    expect(screen.getByRole('button', { name: 'Start again' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Start work' })).toBeEnabled();
  });

  it('an epic has no start (PAN-8078)', () => {
    render(<HomeReadySection ready={[]} readyToStart={[]} filed={[d('PAN-4', { issue: { labels: ['epic'] } }), d('PAN-5', { issue: { title: '[EPIC] Maps' } })]} onOpenIssue={vi.fn()} />);
    expect(screen.getByText('[EPIC] Maps')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /start/i })).toBeNull();
  });

  it('a filed issue asks how to plan and sends nothing by itself (PAN-8025)', () => {
    render(<HomeReadySection ready={[]} readyToStart={[]} filed={[d('PAN-4')]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Plan and start…' }));
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-4');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders nothing when all three lists are empty', () => {
    const { container } = render(<HomeReadySection ready={[]} readyToStart={[]} filed={[]} onOpenIssue={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps its title and says "–" while it has only a blank place (PAN-8285)', () => {
    render(<HomeReadySection ready={[]} readyToStart={[]} filed={[]} onOpenIssue={vi.fn()} placed={blankPlaces('merge')} />);
    expect(screen.getByRole('region', { name: 'Ready when you are' })).toHaveTextContent('Ready when you are–');
    expect(screen.getByText('Ready to merge').parentElement).toHaveTextContent('– · all checks passed');
    expect(screen.queryByText('Just filed')).toBeNull();
  });
});
