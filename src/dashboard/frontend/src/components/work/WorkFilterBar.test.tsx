import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkFilterBar, type WorkLayout } from './WorkFilterBar';
import { useWorkFilters } from '../../lib/work/workRoute';

const refreshDashboardState = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../lib/refresh-dashboard-state', () => ({ refreshDashboardState }));

const counts = { 'not-started': 5, planned: 4, building: 3, review: 2, done: 1 };

function Bar({ layout, onSearchOpen }: { layout: WorkLayout; onSearchOpen?: () => void }) {
  return <WorkFilterBar layout={layout} filters={useWorkFilters()} selection={{ counts, total: 15 }} onSearchOpen={onSearchOpen} />;
}

function show(url: string, layout: WorkLayout = 'list', onSearchOpen?: () => void) {
  window.history.replaceState(null, '', url);
  return render(<QueryClientProvider client={new QueryClient()}><Bar layout={layout} onSearchOpen={onSearchOpen} /></QueryClientProvider>);
}
const search = () => window.location.search;
const pressed = () => screen.getAllByRole('button').filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.textContent);

describe('the filter bar of Work (PAN-8035)', () => {
  beforeEach(() => vi.stubGlobal('fetch', vi.fn(async () => Response.json({}))));
  afterEach(() => { vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

  it('shows the groups with their counts, and nothing filtered', () => {
    show('/work/list');
    expect(screen.getByRole('group', { name: 'Group of issues' })).toHaveTextContent('All 15Not started 5Planned 4Building 3Review and merge 2Done 1');
    expect(pressed()).toEqual(['Current', 'All 15']);
    expect(screen.getByTestId('work-issue-count')).toHaveTextContent('15 issues');
  });

  it('writes each control to the address and takes it back', () => {
    show('/work/list?project=a&q=fix');
    fireEvent.click(screen.getByRole('button', { name: 'Building 3' }));
    expect(search()).toBe('?project=a&q=fix&phase=building');
    for (const [name, param] of [['Blocked', 'blocked'], ['Not ready to merge', 'noPr'], ['Ready to start', 'ready'], ['Include closed-out', 'closedOut']] as const) {
      fireEvent.click(screen.getByRole('button', { name }));
      expect(new URLSearchParams(search()).get(param)).toBe('1');
      expect(pressed()).toEqual(['Current', 'Building 3', name]);
      fireEvent.click(screen.getByRole('button', { name }));
      expect(new URLSearchParams(search()).has(param)).toBe(false);
    }
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort issues' }), { target: { value: 'open' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Group issues' }), { target: { value: 'label' } });
    expect(search()).toBe('?project=a&q=fix&phase=building&sort=open&group=label');
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort issues' }), { target: { value: 'priority' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Group issues' }), { target: { value: 'step' } });
    fireEvent.click(screen.getByRole('button', { name: 'All 15' }));
    expect(search()).toBe('?project=a&q=fix');
  });

  it('has the filters behind "Filters" on a narrow page, and always on a wide one', () => {
    show('/work/list');
    const toggle = screen.getByRole('button', { name: 'Filters' });
    const more = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(toggle).toHaveClass('@[700px]:hidden');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(more).toHaveClass('hidden', '@[700px]:contents');
    expect(more).toContainElement(screen.getByTestId('work-phase-review'));
    expect(more).toContainElement(screen.getByRole('combobox', { name: 'Group issues' }));
    expect(more).not.toContainElement(screen.getByTestId('work-show-flywheel'));
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(more).not.toHaveClass('hidden');
  });

  it('shows an old address of the List as its new filters', () => {
    show('/work/list?phase=ready');
    expect(pressed()).toEqual(['Current', 'Not started 5', 'Ready to start']);
  });

  it('hides with "Canceled" what does not apply, and keeps its values', () => {
    show('/work/list?phase=building&blocked=1');
    fireEvent.click(screen.getByRole('button', { name: 'Canceled' }));
    expect(search()).toBe('?show=canceled&phase=building&blocked=1');
    expect(pressed()).toEqual(['Canceled']);
    expect(screen.queryByRole('button', { name: 'Blocked' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Sort issues' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Current' }));
    expect(pressed()).toEqual(['Current', 'Building 3', 'Blocked']);
  });

  it('leaves with "Flywheel" only what applies to its steps, and keeps the values', () => {
    show('/work/list?phase=building&sort=open');
    fireEvent.click(screen.getByRole('button', { name: 'Flywheel' }));
    expect(search()).toBe('?show=flywheel&phase=building&sort=open');
    expect(pressed()).toEqual(['Flywheel']);
    expect(screen.queryAllByRole('combobox')).toHaveLength(0);
    expect(screen.queryByTestId('work-issue-count')).toBeNull();
    expect(screen.getByRole('button', { name: 'Read all trackers again' })).toBeInTheDocument();
  });

  it('has "Group" only in the List', () => {
    show('/work/board', 'board');
    expect(screen.queryByRole('combobox', { name: 'Group issues' })).toBeNull();
  });

  it('keeps j and Enter in a select away from the rows', () => {
    show('/work/list');
    const onKey = vi.fn();
    document.addEventListener('keydown', onKey);
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Sort issues' }), { key: 'j' });
    document.removeEventListener('keydown', onKey);
    expect(onKey).not.toHaveBeenCalled();
  });

  it('opens the search with "Start agent" and reads the trackers again', async () => {
    const onSearchOpen = vi.fn();
    show('/work/list', 'list', onSearchOpen);
    fireEvent.click(screen.getByTestId('work-start-agent'));
    expect(onSearchOpen).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Read all trackers again' }));
    expect(fetch).toHaveBeenCalledWith('/api/trackers/refresh', { method: 'POST' });
    await waitFor(() => expect(refreshDashboardState).toHaveBeenCalledTimes(1));
  });
});
