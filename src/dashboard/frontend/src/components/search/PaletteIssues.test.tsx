import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../../test-utils/paletteUnderTest';
import { useDashboardStore } from '../../lib/store';

const closed = {
  id: 'old', identifier: 'ABC-42', title: 'Update the checkout mockup', status: 'Completed', state: 'done',
  source: 'github', url: 'https://github.com/example/atlas/issues/42', priority: 2, labels: ['design'],
};
const open = { ...closed, id: 'new', identifier: 'XYZ-22', title: 'Another mockup', state: 'todo', status: 'Todo', source: 'jira' };

function mount(fail = false) {
  const reads: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo) => {
    const url = String(input);
    if (url.startsWith('/api/issues?')) {
      reads.push(url);
      if (fail) throw new Error('offline');
      const description = url.includes('includeDescriptions=1') ? 'An address form' : undefined;
      return Response.json([{ ...closed, description }, open]);
    }
    if (url.startsWith('/api/palette/search')) return Response.json({});
    return Response.json([]);
  }));
  const onClose = vi.fn();
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <CommandPalette isOpen onClose={onClose} onNavigate={vi.fn()} projectPrefix="ABC" />
  </QueryClientProvider>);
  const input = screen.getByRole('combobox', { name: 'Search Overdeck' });
  return { reads, onClose, type: (value: string) => fireEvent.change(input, { target: { value } }) };
}

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(200); });
describe('Issues in the command palette', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/context');
    useDashboardStore.setState({ issuesRaw: [], agentsById: {}, drawer: { issueId: null, tab: 'overview' } });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('loads closed issues in All, leaves tracker links independent and opens the drawer from the title', async () => {
    const { reads, type, onClose } = mount();
    type('ABC-42');
    await settle();
    expect(reads).toEqual(['/api/issues?cycle=all&includeCompleted=true']);
    const link = screen.getByRole('link', { name: 'Open ABC-42 in tracker' });
    expect(link).toHaveAttribute('href', closed.url);
    expect(link).toHaveAttribute('target', '_blank');
    fireEvent.keyDown(link, { key: 'Enter' });
    fireEvent.click(link);
    expect(onClose).not.toHaveBeenCalled();
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
    fireEvent.click(screen.getByText(closed.title));
    await settle();
    expect(useDashboardStore.getState().drawer.issueId).toBe('ABC-42');
    expect(location.pathname).toBe('/context');
  });

  it('filters by state, project and Jira and only requests descriptions on demand', async () => {
    const { reads, type } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Issues' }));
    await settle();
    const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    choose('Issue state', 'closed');
    expect(screen.getByText(closed.title)).toBeVisible();
    expect(screen.queryByText(open.title)).toBeNull();
    choose('Issue state', 'all');
    choose('Project', 'XYZ');
    expect(screen.queryByText(closed.title)).toBeNull();
    choose('Project', '');
    choose('Tracker', 'jira');
    expect(screen.getByText(open.title)).toBeVisible();
    expect(screen.queryByText(closed.title)).toBeNull();
    choose('Tracker', '');
    type('address');
    expect(screen.queryByText(closed.title)).toBeNull();
    expect(reads).toHaveLength(1);
    fireEvent.click(screen.getByLabelText('Search descriptions'));
    await settle();
    expect(reads[1]).toContain('includeDescriptions=1');
    expect(screen.getByText(closed.title)).toBeVisible();
  });

  it('does not retry a failed issue list on each keystroke', async () => {
    useDashboardStore.setState({ issuesRaw: [{ ...open, createdAt: '2026-01-01', updatedAt: '2026-01-01', source: 'jira', state: 'todo' }] });
    const { reads, type } = mount(true);
    type('first');
    await settle();
    type('XYZ-22');
    await settle();
    expect(reads).toHaveLength(1);
    expect(screen.getByText(open.title)).toBeVisible();
    expect(screen.getByText(/Could not load all issues/)).toBeVisible();
  });
});
