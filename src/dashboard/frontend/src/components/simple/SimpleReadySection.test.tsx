/** PAN-6033 WI-10b — Ready when you are: three subgroups, one action each, Show more. */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithStarts as render } from './__tests__/renderWithStarts';
import { d, makeActions } from './__tests__/sheetFixtures';
import { usePlanDialog } from '../../lib/planDialogStore';
import { useDashboardStore } from '../../lib/store';
import { SimpleReadySection } from './SimpleReadySection';

const actions = vi.hoisted(() => ({ current: null as unknown as ReturnType<typeof import('./__tests__/sheetFixtures').makeActions> }));
vi.mock('../../lib/simple/useSimpleActions', () => ({ useSimpleActions: () => actions.current }));

vi.mock('../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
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

describe('SimpleReadySection', () => {
  it('renders the three subgroups, the plans subgroup limited to two rows', () => {
    actions.current = makeActions();
    render(
      <SimpleReadySection
        ready={[d('PAN-1', { prUrl: 'https://example.com/pr/1' })]}
        readyToStart={[d('PAN-2'), d('PAN-3'), d('PAN-4')]}
        filed={[d('PAN-5', { issue: { createdAt: new Date().toISOString() } })]}
        onOpenIssue={vi.fn()}
      />,
    );
    expect(screen.getByText('Ready to merge')).toBeInTheDocument();
    expect(screen.getByText('Just filed')).toBeInTheDocument();
    const plans = screen.getByTestId('simple-ready-to-start');
    expect(within(plans).getByText('Plan is written')).toBeInTheDocument();
    expect(within(plans).getAllByRole('button', { name: 'Start work' })).toHaveLength(2);
    expect(within(plans).getByRole('button', { name: 'Show 1 more' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'See the changes' })).toBeInTheDocument();
    expect(screen.getByText(/filed 1m ago/)).toBeInTheDocument();
  });

  it('sends the issue id to merge', () => {
    actions.current = makeActions();
    render(<SimpleReadySection ready={[d('PAN-1')]} readyToStart={[]} filed={[]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge to main' }));
    expect(actions.current.merge.mutate).toHaveBeenCalledWith({ issueId: 'PAN-1' });
  });

  it('a pending start blocks its own row only, and a refusal shows there (PAN-7978)', async () => {
    actions.current = makeActions();
    let refuse: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { refuse = resolve; }));
    render(<SimpleReadySection ready={[]} readyToStart={['PAN-2', 'PAN-3'].map((id) => d(id, { issue: { hasPlan: true } }))} filed={[]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Start work' })[0]!);
    expect(await screen.findByRole('button', { name: 'Starting…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Start work' })).toBeEnabled();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agents', expect.objectContaining({ body: JSON.stringify({ issueId: 'PAN-2' }) })));
    await act(async () => { refuse(Response.json({ error: 'Workspace creation failed' }, { status: 500 })); });
    expect(await screen.findByRole('alert')).toHaveTextContent('The start failed: Overdeck could not prepare the code.');
    expect(screen.getByRole('button', { name: 'Start again' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Start work' })).toBeEnabled();
  });

  it('a filed issue asks how to plan and sends nothing by itself (PAN-8025)', () => {
    actions.current = makeActions();
    render(<SimpleReadySection ready={[]} readyToStart={[]} filed={[d('PAN-4')]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Plan and start…' }));
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-4');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders nothing when all three lists are empty', () => {
    actions.current = makeActions();
    const { container } = render(<SimpleReadySection ready={[]} readyToStart={[]} filed={[]} onOpenIssue={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
