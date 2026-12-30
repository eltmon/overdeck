import { useRef, useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import type { SearchResult } from '../../hooks/useSearch';
import { SearchModal } from './SearchModal';
import { GitHubIcon } from '../shared/branding';
import { useOverlayPanel } from '../frame/useOverlayPanel';
import { useDashboardStore } from '../../lib/store';

const mockUseSearch = vi.fn();
const mockPrefetchQuery = vi.fn().mockResolvedValue(undefined);

HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as any;

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: vi.fn(),
  useIsFetching: vi.fn(),
}));

vi.mock('../../hooks/useSearch', () => ({
  useSearch: (...args: unknown[]) => mockUseSearch(...args),
}));

vi.mock('../issue-times/useWordsOf', () => ({ useWordsOf: () => (id: string) => ({ text: `The word of ${id}` }) }));

const searchResult: SearchResult = {
  issue: {
    id: '1',
    identifier: 'PAN-123',
    title: 'Fix dashboard search bug',
    description: 'The search feature has a critical issue',
    status: 'In Progress',
    priority: 1,
    labels: ['bug'],
    url: 'https://example.com/PAN-123',
    createdAt: '2024-01-01',
    updatedAt: '2024-01-02',
    source: 'linear',
  },
  score: 100,
  matchType: 'identifier',
};

describe('SearchModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useQueryClient).mockReturnValue({
      prefetchQuery: mockPrefetchQuery,
    } as any);
    vi.mocked(useIsFetching).mockReturnValue(0);

    mockUseSearch.mockImplementation((query: string) => {
      if (query.length < 2) {
        return {
          groupedResults: {},
          isSearching: false,
          hasResults: false,
          resultCount: 0,
        };
      }

      return {
        groupedResults: {
          linear: [searchResult],
        },
        isSearching: false,
        hasResults: true,
        resultCount: 1,
      };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows the GitHub mark in the source filter and in a GitHub result', () => {
    const github = { ...searchResult, issue: { ...searchResult.issue, source: 'github' as const } };
    mockUseSearch.mockReturnValue({ groupedResults: { github: [github] }, isSearching: false, hasResults: true, resultCount: 1 });
    render(<SearchModal isOpen onClose={vi.fn()} onSelectIssue={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText('Search all issues…'), { target: { value: 'PAN' } });

    const { container } = render(<GitHubIcon />);
    const drawing = container.querySelector('path')?.getAttribute('d');
    const inFilter = screen.getByRole('button', { name: 'Github' }).querySelector('svg');
    const inRow = screen.getByText('PAN-123').parentElement?.querySelector('svg');
    for (const mark of [inFilter, inRow]) {
      expect(mark?.querySelector('path')).toHaveAttribute('d', drawing);
      expect(mark).toHaveAttribute('aria-hidden', 'true');
      expect(mark).toHaveClass('w-3', 'h-3');
    }
  });

  it('selects issue and closes modal when search result is clicked', async () => {
    const onClose = vi.fn();
    const onSelectIssue = vi.fn();

    render(
      <SearchModal
        isOpen={true}
        onClose={onClose}
        onSelectIssue={onSelectIssue}
      />
    );

    fireEvent.change(screen.getByPlaceholderText('Search all issues…'), {
      target: { value: 'PAN' },
    });

    // PAN-8028: the word of the issue, not the tracker's status.
    expect(await screen.findByTestId('search-issue-state')).toHaveTextContent('The word of PAN-123');
    expect(screen.queryByText('In Progress')).toBeNull();
    fireEvent.click(await screen.findByText('Fix dashboard search bug'));

    await waitFor(() => {
      expect(onSelectIssue).toHaveBeenCalledWith('PAN-123');
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('opens tracker link without selecting issue or closing modal', async () => {
    const onClose = vi.fn();
    const onSelectIssue = vi.fn();
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null);

    render(
      <SearchModal
        isOpen={true}
        onClose={onClose}
        onSelectIssue={onSelectIssue}
      />
    );

    fireEvent.change(screen.getByPlaceholderText('Search all issues…'), {
      target: { value: 'PAN' },
    });

    fireEvent.click(await screen.findByTitle('Open in tracker'));

    expect(windowOpen).toHaveBeenCalledWith(
      'https://example.com/PAN-123',
      '_blank',
      'noopener,noreferrer'
    );
    expect(onSelectIssue).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not claim there are no issues while the issue cache is loading', () => {
    vi.mocked(useIsFetching).mockReturnValue(1);
    mockUseSearch.mockReturnValue({
      groupedResults: {}, isSearching: false, hasResults: false, resultCount: 0,
    });

    render(<SearchModal isOpen onClose={vi.fn()} onSelectIssue={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText('Search all issues…'), { target: { value: 'MIN-857' } });

    expect(screen.getByText('Searching...')).toBeInTheDocument();
    expect(screen.queryByText('No issues found')).not.toBeInTheDocument();
  });

  it('says that not all tickets are read, and not that there are none, while the list is read (PAN-7690)', () => {
    mockUseSearch.mockReturnValue({ groupedResults: {}, isSearching: false, hasResults: false, resultCount: 0 });
    useDashboardStore.setState({ ticketsBeingRead: [{ repository: 'acme/shop', prefix: 'SHOP', projectKeys: ['shop'], read: 1_684, total: 3_000 }] });
    const { unmount } = render(<SearchModal isOpen onClose={vi.fn()} onSelectIssue={vi.fn()} />);
    expect(screen.getByTestId('tickets-being-read')).toHaveTextContent('1,684 of 3,000 tickets read');
    fireEvent.change(screen.getByPlaceholderText('Search all issues…'), { target: { value: 'login' } });
    expect(screen.getByText('Nothing here yet. 1,684 of 3,000 tickets read.')).toBeInTheDocument();
    unmount();

    // Another project, whose tickets are all there.
    render(<SearchModal isOpen onClose={vi.fn()} onSelectIssue={vi.fn()} projectPrefix="DONE" />);
    fireEvent.change(screen.getByPlaceholderText('Search DONE issues…'), { target: { value: 'login' } });
    expect(screen.getByText('No issues found')).toBeInTheDocument();
    expect(screen.queryByTestId('tickets-being-read')).toBeNull();
    useDashboardStore.setState({ ticketsBeingRead: [] });
  });

  it('places the tracker group with the strongest match first', () => {
    mockUseSearch.mockReturnValue({
      groupedResults: {
        github: [{ ...searchResult, score: 50, matchType: 'title', issue: { ...searchResult.issue, id: '2', identifier: 'PAN-2467', source: 'github' } }],
        linear: [{ ...searchResult, score: 100, matchType: 'identifier', issue: { ...searchResult.issue, identifier: 'MIN-857' } }],
      },
      isSearching: false,
      hasResults: true,
      resultCount: 2,
    });

    render(<SearchModal isOpen onClose={vi.fn()} onSelectIssue={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText('Search all issues…'), { target: { value: 'MIN-857' } });

    const items = screen.getAllByRole('option');
    expect(items[0]).toHaveTextContent('MIN-857');
    expect(items[1]).toHaveTextContent('PAN-2467');
  });

  it('prefetches the lightweight list on open and the includeDescriptions=1 list only after Deep search is checked', async () => {
    mockUseSearch.mockReturnValue({
      groupedResults: {}, isSearching: false, hasResults: false, resultCount: 0,
    });
    const fullDescriptionCalls = () => mockPrefetchQuery.mock.calls.filter(([options]) =>
      (options as { queryKey: unknown[] }).queryKey.includes('full-descriptions'));

    render(<SearchModal isOpen onClose={vi.fn()} onSelectIssue={vi.fn()} />);

    expect(mockPrefetchQuery).toHaveBeenCalled();
    expect(fullDescriptionCalls()).toHaveLength(0);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Deep search' }));

    expect(fullDescriptionCalls()).toHaveLength(1);
    const [options] = fullDescriptionCalls()[0] as [{ queryKey: unknown[]; queryFn: () => Promise<unknown> }];
    expect(options.queryKey).toEqual(['issues', 'current', true, 'full-descriptions']);

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await options.queryFn();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(String(fetchMock.mock.calls[0][0])).toContain('includeDescriptions=1');
  });

  it('offers a Jira source filter (PAN-5152)', () => {
    mockUseSearch.mockReturnValue({
      groupedResults: {}, isSearching: false, hasResults: false, resultCount: 0,
    });

    render(<SearchModal isOpen onClose={vi.fn()} onSelectIssue={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Jira' })).toBeInTheDocument();
  });

  it('carries role="dialog", so Escape closes it first and leaves a panel behind it open (PAN-7073 review fix)', () => {
    mockUseSearch.mockReturnValue({
      groupedResults: {}, isSearching: false, hasResults: false, resultCount: 0,
    });

    function PanelStandIn({ onClose }: { onClose: () => void }) {
      const panelRef = useRef<HTMLDivElement | null>(null);
      useOverlayPanel({ panelRef, active: true, level: 1, onClose });
      return <div ref={panelRef} tabIndex={-1} data-testid="panel-stand-in" />;
    }

    function Harness() {
      const [panelOpen, setPanelOpen] = useState(true);
      const [searchOpen, setSearchOpen] = useState(true);
      return (
        <>
          {panelOpen && <PanelStandIn onClose={() => setPanelOpen(false)} />}
          <SearchModal isOpen={searchOpen} onClose={() => setSearchOpen(false)} onSelectIssue={vi.fn()} />
        </>
      );
    }

    render(<Harness />);
    expect(screen.getByRole('dialog', { name: 'Search' })).toBeInTheDocument();
    expect(screen.getByTestId('panel-stand-in')).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull();
    expect(screen.getByTestId('panel-stand-in')).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('panel-stand-in')).toBeNull();
  });
});
