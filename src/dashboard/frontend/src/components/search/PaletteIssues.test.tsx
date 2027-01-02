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
    useDashboardStore.setState({ ticketsBeingRead: [], issuesRaw: [], agentsById: {}, drawer: { issueId: null, tab: 'overview' } });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('loads closed issues in All, leaves tracker links independent and opens the drawer from the title', async () => {
    const { reads, type, onClose } = mount();
    type('ABC-42');
    await settle();
    expect(reads).toEqual(['/api/issues?cycle=all&includeCompleted=true']);
    const link = screen.getByRole('link', { name: /: open ABC-42 in tracker$/ });
    expect(link).toHaveAttribute('href', closed.url);
    expect(link).toHaveAttribute('target', '_blank');
    fireEvent.keyDown(link, { key: 'Enter' });
    fireEvent.click(link);
    expect(onClose).not.toHaveBeenCalled();
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
    // The link itself: from a text inside it, happy-dom follows the address before React prevents that.
    fireEvent.click(screen.getByRole('link', { name: closed.title }));
    await settle();
    expect(useDashboardStore.getState().drawer.issueId).toBe('ABC-42');
    expect(location.pathname).toBe('/context');
  });

  it('selects the first remaining issue at the top after a filter hides the selection', async () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Issues' }));
    await settle();
    const state = screen.getByLabelText('Issue state');
    fireEvent.change(state, { target: { value: 'open' } });
    expect(screen.getByRole('option', { selected: true, name: /Another mockup/ })).toBeVisible();
    const list = screen.getByRole('listbox');
    list.scrollTop = 480;
    fireEvent.change(state, { target: { value: 'closed' } });
    expect(list.scrollTop).toBe(0);
    expect(screen.getByRole('option', { selected: true, name: /Update the checkout/ })).toBeVisible();
    fireEvent.keyDown(screen.getByLabelText('Search Overdeck'), { key: 'Enter' });
    await settle();
    expect(useDashboardStore.getState().drawer.issueId).toBe('ABC-42');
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

  it('keeps the loading message until the first full list arrives', async () => {
    const { type } = mount();
    type('ABC-42');
    expect(screen.getByText('Reading issues…')).toBeVisible();
    expect(screen.queryByText(/No results/)).toBeNull();
    await settle();
    expect(screen.queryByText('Reading issues…')).toBeNull();
    expect(screen.getByText(closed.title)).toBeVisible();
  });

  it('reports an incomplete project while its tracker still has tickets to send', async () => {
    useDashboardStore.setState({ ticketsBeingRead: [{ repository: 'org/shop', prefix: 'SHOP', projectKeys: ['shop'], read: 3, total: 20 }] });
    const { type } = mount();
    type('unmatched');
    await settle();
    expect(screen.getByTestId('tickets-being-read')).toHaveTextContent('3 of 20 tickets read');
    expect(screen.queryByText(/No results/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Issues' }));
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'ABC' } });
    expect(screen.queryByTestId('tickets-being-read')).toBeNull();
    expect(screen.getByText(/No results/)).toBeVisible();
  });

  it('puts an exact identifier above another tracker’s title match', async () => {
    useDashboardStore.setState({ issuesRaw: [{ ...open, title: 'Follow ABC-42', createdAt: '2026-01-01', updatedAt: '2026-01-01', source: 'jira', state: 'todo' }] });
    const { type } = mount();
    type('ABC-42');
    await settle();
    expect(Array.from(document.querySelectorAll('[cmdk-item][data-value^="issue-"]'), row => row.getAttribute('data-value')))
      .toEqual(['issue-ABC-42', 'issue-XYZ-22']);
  });

  it('keeps the GitHub mark on the external link inside the named dialog', async () => {
    const { type } = mount();
    type('ABC-42');
    await settle();
    const tracker = screen.getByRole('link', { name: /: open ABC-42 in tracker$/ });
    expect(screen.getByRole('dialog', { name: 'Search' })).toContainElement(tracker);
    expect(tracker).toHaveTextContent('GitHub');
    expect(tracker.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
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
