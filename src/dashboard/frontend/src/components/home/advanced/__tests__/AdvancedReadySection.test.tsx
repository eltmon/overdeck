/** PAN-6033 WI-13 — Ready for a go-ahead: Diff, Merge, Start work, Show more, pipeline link. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureNavigation, d, makeActions } from './fixtures';
import { AdvancedReadySection } from '../AdvancedReadySection';

const actions = vi.hoisted(() => ({ current: null as unknown as ReturnType<typeof import('./fixtures').makeActions> }));
vi.mock('../../../../lib/simple/useSimpleActions', () => ({ useSimpleActions: () => actions.current }));

let nav: ReturnType<typeof captureNavigation> | null = null;
afterEach(() => {
  nav?.restore();
  nav = null;
  cleanup();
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

  it('Merge sends the issue id', () => {
    actions.current = makeActions();
    render(<AdvancedReadySection ready={[d('PAN-1')]} readyToStart={[d('PAN-2')]} filed={[]} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(actions.current.merge.mutate).toHaveBeenCalledWith({ issueId: 'PAN-1' });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    expect(actions.current.startWork.mutate).toHaveBeenCalledWith({ issueId: 'PAN-2' });
  });

  it('shows three planned rows and Show 1 more for four', () => {
    actions.current = makeActions();
    render(<AdvancedReadySection ready={[]} readyToStart={['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4'].map((id) => d(id, { taskProgress: { completed: 0, total: 4 } }))} filed={[]} now={NOW} />);
    expect(screen.getByText('Planned, not started')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Start work' })).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Show 1 more' })).toBeInTheDocument();
    expect(screen.getAllByText('4 tasks')).toHaveLength(3);
  });

  it('Open the pipeline pushes /pipeline', () => {
    actions.current = makeActions();
    nav = captureNavigation();
    render(<AdvancedReadySection ready={[]} readyToStart={[d('PAN-2')]} filed={[]} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open the pipeline' }));
    expect(nav.paths).toEqual(['/pipeline']);
  });
});
