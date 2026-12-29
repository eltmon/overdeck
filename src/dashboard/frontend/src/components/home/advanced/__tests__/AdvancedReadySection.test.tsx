/** PAN-6033 WI-13 — Ready for a go-ahead: Diff, Merge, Start work, Show more, pipeline link. */
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithStarts as render } from '../../../simple/__tests__/renderWithStarts';
import { captureNavigation, d, makeActions } from './fixtures';
import { useDashboardStore } from '../../../../lib/store';
import { AdvancedReadySection } from '../AdvancedReadySection';

const actions = vi.hoisted(() => ({ current: null as unknown as ReturnType<typeof import('./fixtures').makeActions> }));
vi.mock('../../../../lib/simple/useSimpleActions', () => ({ useSimpleActions: () => actions.current }));

vi.mock('../../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

let nav: ReturnType<typeof captureNavigation> | null = null;
afterEach(() => {
  nav?.restore();
  nav = null;
  cleanup();
  vi.unstubAllGlobals();
});

const NOW = Date.parse('2026-12-04T12:00:00Z');

describe('AdvancedReadySection', () => {
  it('Diff opens the files tab through the URL door', () => {
    actions.current = makeActions();
    nav = captureNavigation();
    render(<AdvancedReadySection ready={[d('PAN-1')]} readyToStart={[]} filed={[]} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Diff' }));
    expect(nav.paths).toEqual(['/issues/PAN-1?tab=files']);
    expect(nav.pops).toHaveBeenCalledTimes(1);
  });

  it('Merge sends the issue id, and a failed start shows in its row', async () => {
    const fetchMock = vi.fn(async () => Response.json({ error: 'boom' }, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE, issuesRaw: [{ identifier: 'PAN-2', hasPlan: true }] } as never);
    actions.current = makeActions();
    render(<AdvancedReadySection ready={[d('PAN-1')]} readyToStart={[d('PAN-2', { issue: { hasPlan: true } })]} filed={[]} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(actions.current.merge.mutate).toHaveBeenCalledWith({ issueId: 'PAN-1' });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agents', expect.objectContaining({ body: JSON.stringify({ issueId: 'PAN-2' }) })));
    expect(await screen.findByRole('alert')).toHaveTextContent('The start failed: boom');
    expect(screen.getByRole('button', { name: 'Start again' })).toBeEnabled();
  });

  it('shows three planned rows and Show 1 more for four', () => {
    actions.current = makeActions();
    render(<AdvancedReadySection ready={[]} readyToStart={['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4'].map((id) => d(id, { taskProgress: { completed: 0, total: 4 } }))} filed={[]} now={NOW} />);
    expect(screen.getByText('Planned, not started')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Start work' })).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Show 1 more' })).toBeInTheDocument();
    expect(screen.getAllByText('4 tasks')).toHaveLength(3);
  });

  it('a filed issue offers Plan and start… (PAN-8025)', () => {
    actions.current = makeActions();
    render(<AdvancedReadySection ready={[]} readyToStart={[]} filed={[d('PAN-5')]} now={NOW} />);
    expect(screen.getByRole('button', { name: 'Plan and start…' })).toBeEnabled();
  });

  it('Open the pipeline pushes /pipeline', () => {
    actions.current = makeActions();
    nav = captureNavigation();
    render(<AdvancedReadySection ready={[]} readyToStart={[d('PAN-2')]} filed={[]} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open the pipeline' }));
    expect(nav.paths).toEqual(['/pipeline']);
  });
});
