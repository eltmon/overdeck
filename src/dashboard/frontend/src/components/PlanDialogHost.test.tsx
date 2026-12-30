/** PAN-8025: the app has one plan window, and every place opens it through the store. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openIssuePlanDialog, usePlanDialog } from '../lib/planDialogStore';
import { refreshDashboardState } from '../lib/refresh-dashboard-state';
import { useDashboardStore } from '../lib/store';
import type { Issue } from '../types';
import { PlanDialogHost } from './PlanDialogHost';

vi.mock('../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
vi.mock('./PlanDialog', () => ({
  PlanDialog: ({ issue, onClose, onComplete }: { issue: Issue; onClose: () => void; onComplete: () => void }) => (
    <div role="dialog" aria-label={issue.title}>
      <button onClick={onClose}>close</button>
      <button onClick={onComplete}>complete</button>
    </div>
  ),
}));

beforeEach(() => {
  vi.mocked(refreshDashboardState).mockClear();
  usePlanDialog.setState({ planDialogIssue: null });
  useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE, issuesRaw: [{ identifier: 'PAN-1', title: 'Do it' }] } as never);
  render(<QueryClientProvider client={new QueryClient()}><PlanDialogHost /></QueryClientProvider>);
});

describe('PlanDialogHost', () => {
  it('shows the plan window of the issue, in whatever case its ID was written, and closes it', async () => {
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => openIssuePlanDialog('pan-1'));
    expect(await screen.findByRole('dialog', { name: 'Do it' })).toBeInTheDocument();
    fireEvent.click(screen.getByText('close'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(refreshDashboardState).not.toHaveBeenCalled();
  });

  it('opens for an issue that is not loaded, and reads the state again when the window is through', async () => {
    act(() => openIssuePlanDialog('PAN-99'));
    expect(await screen.findByRole('dialog', { name: 'PAN-99' })).toBeInTheDocument();
    fireEvent.click(screen.getByText('complete'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(refreshDashboardState).toHaveBeenCalledTimes(1);
  });
});
