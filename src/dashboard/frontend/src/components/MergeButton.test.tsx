/** PAN-8025: the Merge button of a row in the left column and of the inspector asks first. */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../lib/store';
import { MergeButton } from './MergeButton';
import { renderWithStarts as render } from './simple/__tests__/renderWithStarts';

vi.mock('../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
vi.mock('../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const seed = (state: string, facts: Record<string, unknown> = {}) => useDashboardStore.setState({
  ...INITIAL_READ_MODEL_STATE, derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state, ...facts } },
} as never);

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('MergeButton', () => {
  it.each(['card', 'inspector'] as const)('%s: a press and Cancel send nothing, the confirmation sends one request', async (variant) => {
    seed('ready');
    const onRow = vi.fn();
    render(<div onClick={onRow}><MergeButton issueId="PAN-1" variant={variant} /></div>);
    const button = screen.getByRole('button', { name: 'Merge' });
    fireEvent.click(button);
    expect(onRow).toHaveBeenCalledTimes(variant === 'card' ? 0 : 1);
    const question = await screen.findByRole('alertdialog', { name: 'Merge PAN-1 to main?' });
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(button);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge to main' }));
    await waitFor(() => expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/issues/PAN-1/merge']));
  });

  it('names no pull request, because a project that stays on this computer has none (PAN-8021)', async () => {
    seed('ready', { staysLocal: true });
    render(<MergeButton issueId="PAN-1" variant="inspector" />);
    fireEvent.click(screen.getByTestId('merge-btn'));
    const question = await screen.findByRole('alertdialog', { name: 'Merge PAN-1 to main?' });
    expect(question).toHaveTextContent('Overdeck checks the review and the tests once more, then merges.');
    expect(question.textContent).not.toMatch(/\bPR\b|pull request/i);
  });

  it('shows only for an issue that is ready to merge', () => {
    seed('in-review');
    render(<MergeButton issueId="PAN-1" variant="card" />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
