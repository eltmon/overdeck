/** PAN-6033 WI-13 — Ready for a go-ahead: Diff, Merge, Start work, Show more, pipeline link. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithStarts as render } from '../../../simple/__tests__/renderWithStarts';
import { captureNavigation, d } from './fixtures';
import { useDashboardStore } from '../../../../lib/store';
import { pickupStateAnswer } from '../../../../test-utils/pickupStateAnswer';
import { AdvancedReadySection } from '../AdvancedReadySection';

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
    nav = captureNavigation();
    render(<AdvancedReadySection ready={[d('PAN-1')]} readyToStart={[]} filed={[]} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Diff' }));
    expect(nav.paths).toEqual(['/issues/PAN-1?tab=files']);
    expect(nav.pops).toHaveBeenCalledTimes(1);
  });

  it('Merge asks first and sends one request after the confirmation (PAN-8025)', async () => {
    const fetchMock = vi.fn(async (_url: string) => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    render(<AdvancedReadySection ready={[d('PAN-1')]} readyToStart={[]} filed={[]} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    const question = await screen.findByRole('alertdialog', { name: 'Merge PAN-1 to main?' });
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge to main' }));
    await waitFor(() => expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/issues/PAN-1/merge']));
  });

  it('a failed start shows in its row', async () => {
    const fetchMock = vi.fn(async (url: string) => (
      url.startsWith('/api/backlog/issue-state') ? pickupStateAnswer() : Response.json({ error: 'boom' }, { status: 500 })));
    vi.stubGlobal('fetch', fetchMock);
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE, issuesRaw: [{ identifier: 'PAN-2', hasPlan: true }] } as never);
    render(<AdvancedReadySection ready={[]} readyToStart={[d('PAN-2', { issue: { hasPlan: true } })]} filed={[]} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agents', expect.objectContaining({ body: JSON.stringify({ issueId: 'PAN-2' }) })));
    expect(await screen.findByRole('alert')).toHaveTextContent('The start failed: boom');
    expect(screen.getByRole('button', { name: 'Start again' })).toBeEnabled();
  });

  it('an epic has no start (PAN-8078)', () => {
    render(<AdvancedReadySection ready={[]} readyToStart={[]} filed={[d('PAN-4', { issue: { labels: ['epic'] } }), d('PAN-5', { issue: { title: '[EPIC] Maps' } })]} now={NOW} />);
    expect(screen.getByText('[EPIC] Maps')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /start/i })).toBeNull();
  });

  it('shows three planned rows and Show 1 more for four', () => {
    render(<AdvancedReadySection ready={[]} readyToStart={['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4'].map((id) => d(id, { taskProgress: { completed: 0, total: 4 } }))} filed={[]} now={NOW} />);
    expect(screen.getByText('Planned, not started')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Start work' })).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Show 1 more' })).toBeInTheDocument();
    expect(screen.getAllByText('· 4 tasks')).toHaveLength(3);
  });

  it('a filed issue offers Plan and start… (PAN-8025)', () => {
    render(<AdvancedReadySection ready={[]} readyToStart={[]} filed={[d('PAN-5')]} now={NOW} />);
    expect(screen.getByRole('button', { name: 'Plan and start…' })).toBeEnabled();
  });

  it('Open the pipeline pushes /pipeline', () => {
    nav = captureNavigation();
    render(<AdvancedReadySection ready={[]} readyToStart={[d('PAN-2')]} filed={[]} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open the pipeline' }));
    expect(nav.paths).toEqual(['/pipeline']);
  });
});
