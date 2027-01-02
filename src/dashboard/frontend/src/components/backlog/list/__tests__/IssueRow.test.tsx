import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../../../lib/store';
import { IssueRow, type IssueRowProps } from '../IssueRow';
import { IssueTableHead } from '../IssueTableHead';
import { PICKUP_ORDER } from '../backlogRows';

function renderRow(over: Partial<IssueRowProps> = {}) {
  const props: IssueRowProps = {
    issueId: 'PAN-42',
    title: 'Zone lock reader',
    rank: 3,
    size: 'M',
    status: { tone: 'need', headline: 'Not released', rest: ': nobody has told it to start', action: 'start' },
    filter: '',
    testId: 'backlog-row',
    onOpen: vi.fn(),
    onAction: vi.fn(),
    onContextMenuOpen: vi.fn(),
    ...over,
  };
  render(<QueryClientProvider client={new QueryClient()}><IssueRow {...props} /></QueryClientProvider>);
  return { props, row: screen.getByTestId(props.testId) };
}

describe('IssueRow', () => {
  it('shows every column, with – for a missing rank and size', () => {
    const { row } = renderRow({ rank: null, size: null });
    expect(row.querySelector('[data-cell="rank"]')).toHaveTextContent('–');
    expect(row.querySelector('[data-cell="size"]')).toHaveTextContent('–');
    expect(row.querySelector('[data-cell="id"]')).toHaveTextContent('PAN-42');
    expect(row.querySelector('[data-cell="title"]')).toHaveTextContent('Zone lock reader');
    expect(row.querySelector('[data-cell="status"]')).toHaveTextContent('Not released: nobody has told it to start');
    expect(row.querySelector('[data-cell="age"]')).toBeEmptyDOMElement();
  });

  it('wraps the first case-insensitive filter match in the id and the title in <mark>', () => {
    const { row } = renderRow({ filter: 'pan-4', title: 'Reader for PAN-4x' });
    const marks = row.querySelectorAll('mark');
    expect([...marks].map((m) => m.textContent)).toEqual(['PAN-4', 'PAN-4']);

    const second = renderRowAgain({ filter: 'READER', title: 'Zone lock reader and reader' });
    const titleMarks = second.querySelector('[data-cell="title"]')!.querySelectorAll('mark');
    expect(titleMarks).toHaveLength(1);
    expect(titleMarks[0]!.textContent).toBe('reader');
  });

  it('Enter and Space call onOpen with the id', () => {
    const { props, row } = renderRow();
    fireEvent.keyDown(row, { key: 'Enter' });
    fireEvent.keyDown(row, { key: ' ' });
    expect(props.onOpen).toHaveBeenCalledTimes(2);
    expect(props.onOpen).toHaveBeenCalledWith('PAN-42');
  });

  it('a click on the row opens the issue', () => {
    const { props, row } = renderRow();
    fireEvent.click(row);
    expect(props.onOpen).toHaveBeenCalledWith('PAN-42');
  });

  it('the number and the title are links, no tab stops, and open the issue once; only the title has the row menu (PAN-8072)', () => {
    const { props } = renderRow();
    const links = ['PAN-42', 'Zone lock reader'].map((name) => screen.getByRole('link', { name }));
    for (const link of links) {
      expect(link).toHaveAttribute('href', '/issues/PAN-42');
      expect(link).toHaveAttribute('tabindex', '-1');
      fireEvent.click(link, { ctrlKey: true });
    }
    expect(props.onOpen).not.toHaveBeenCalled();
    links.forEach((link) => fireEvent.click(link));
    expect(props.onOpen).toHaveBeenCalledTimes(2);

    expect(fireEvent.contextMenu(links[0]!)).toBe(true);
    expect(props.onContextMenuOpen).not.toHaveBeenCalled();
    fireEvent.contextMenu(links[1]!);
    expect(props.onContextMenuOpen).toHaveBeenCalledExactlyOnceWith('PAN-42');
  });

  it.each([true, false])('the hover card shows on number and title only with peek=%s, and then no tooltip (PAN-8072)', (peek) => {
    vi.useFakeTimers();
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    useDashboardStore.setState({ issuesRaw: [{ id: '1', identifier: 'PAN-42', title: 'Zone lock reader', status: 'Todo' }] } as never);
    const { row } = renderRow({ peek, tooltip: 'spent $2' });
    for (const cell of ['id', 'title']) {
      const element = row.querySelector(`[data-cell="${cell}"]`)!;
      if (peek) expect(element).toHaveAttribute('title', '');
      else expect(element).not.toHaveAttribute('title');
      fireEvent.mouseEnter(element);
      act(() => { vi.advanceTimersByTime(400); });
      expect(document.querySelector('[data-component="issue-peek"]') !== null).toBe(peek);
      fireEvent.keyDown(window, { key: 'Escape' });
    }
    cleanup();
    useDashboardStore.setState({ issuesRaw: [] });
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('a click on ⋯ dispatches a contextmenu event that reaches a listener on the row', () => {
    const { props, row } = renderRow();
    const listener = vi.fn();
    row.addEventListener('contextmenu', listener);
    fireEvent.click(screen.getByTestId('row-menu-button'));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(props.onContextMenuOpen).toHaveBeenCalledWith('PAN-42');
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it('has no ⋯ and no row menu without onContextMenuOpen, and still opens (PAN-8573)', () => {
    const { props, row } = renderRow({ onContextMenuOpen: undefined });
    const onMenu = vi.fn();
    row.parentElement!.addEventListener('contextmenu', onMenu);
    expect(screen.queryByTestId('row-menu-button')).toBeNull();
    // The browser's own menu opens.
    expect(fireEvent.contextMenu(row)).toBe(true);
    fireEvent.click(row);
    expect(props.onOpen).toHaveBeenCalledExactlyOnceWith('PAN-42');
  });

  it('the action button calls onAction and not onOpen', () => {
    const { props } = renderRow();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(props.onAction).toHaveBeenCalledWith('start');
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it('draws the conversation that builds the issue as a link that does not open the issue (PAN-7562)', () => {
    const { props, row } = renderRow({
      status: { tone: 'live', headline: 'Building', rest: ': Fix login', link: { text: 'Fix login', href: '/conv/41' } },
    });
    expect(row.querySelector('[data-cell="status"]')).toHaveTextContent('Building: Fix login');
    expect(row).toHaveAccessibleName('PAN-42 Zone lock reader: Building: Fix login');
    const link = screen.getByRole('link', { name: 'Fix login' });
    expect(link).toHaveAttribute('href', '/conv/41');
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);
    fireEvent.keyDown(link, { key: 'Enter' });
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  describe('its times (PAN-7616)', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('says how long it is in its state, before the action button, and how long it is open', () => {
      const now = Date.parse('2026-12-27T12:00:00Z');
      vi.useFakeTimers({ now });
      useDashboardStore.setState({
        derivedIssueStateByIssueId: { 'PAN-42': { issueId: 'PAN-42', state: 'planned', times: { spans: [{ step: 'start', from: now - 125 * 60_000 }], usual: { start: 60_000 } } } },
        issuesRaw: [{ id: '1', identifier: 'PAN-42', title: 'T', status: 'Todo', priority: 0, labels: [], url: '', createdAt: '2026-12-23T09:00:00Z', updatedAt: '2026-12-26T09:00:00Z' }],
      } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
      const { row } = renderRow();
      const time = screen.getByTestId('issue-state-time');
      expect(time).toHaveTextContent(/^2h 5m$/);
      expect(time.className).toContain('--thread-strong-weight');
      expect(time.compareDocumentPosition(screen.getByTestId('row-action-start'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(row.querySelector('[data-cell="age"]')).toHaveTextContent(/^4d 3h$/);
      expect(row).toHaveAccessibleDescription('2h 5m 4d 3h');
    });

    it('shows the time of its words when they have a moment of their own (PAN-7647)', () => {
      const now = Date.parse('2026-12-27T12:00:00Z');
      vi.useFakeTimers({ now });
      useDashboardStore.setState({
        derivedIssueStateByIssueId: { 'PAN-42': { issueId: 'PAN-42', state: 'planned', times: { spans: [{ step: 'start', from: 0 }] } } }, issuesRaw: [],
      } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
      const status = { tone: 'wait', headline: 'Waiting', rest: ': Fix login' } as const;
      renderRow({ status: { ...status, since: now - 5 * 60_000 } });
      expect(screen.getByTestId('issue-state-time')).toHaveTextContent(/^5m$/);
      cleanup();
      renderRow({ status: { ...status, since: null } });
      expect(screen.queryByTestId('issue-state-time')).toBeNull();
    });

    it('takes the open time from its list, and leaves out a time in the state that nobody knows (PAN-7647)', () => {
      vi.useFakeTimers({ now: Date.parse('2026-12-27T12:00:00Z') });
      useDashboardStore.setState({
        derivedIssueStateByIssueId: { 'PAN-42': { issueId: 'PAN-42', state: 'planned', times: { spans: [{ step: 'start', from: null }] } } }, issuesRaw: [],
      } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
      const { row } = renderRow({ opened: { createdAt: '2026-04-07T07:00:00Z' } });
      expect(screen.queryByTestId('issue-state-time')).toBeNull();
      expect(row.querySelector('[data-cell="age"]')).toHaveTextContent(/^264d 5h$/);
      expect(row).toHaveAccessibleDescription(/^\s*264d 5h$/);
      expect(row).not.toHaveTextContent('not known');
    });
  });

  it('shows no action button without onAction', () => {
    renderRow({ onAction: undefined });
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
  });
});

function renderRowAgain(over: Partial<IssueRowProps>) {
  const { container } = render(
    <IssueRow
      issueId="PAN-9"
      title=""
      rank={1}
      size="S"
      status={{ tone: 'wait', headline: 'Starts next', rest: ': first in line' }}
      filter=""
      testId="pipeline-row"
      onOpen={vi.fn()}
      onContextMenuOpen={vi.fn()}
      {...over}
    />,
  );
  return container.querySelector('[data-testid="pipeline-row"]')!;
}

describe('IssueTableHead', () => {
  it('column buttons carry aria-sort and call onSort with their key', () => {
    const onSort = vi.fn();
    render(
      <IssueTableHead filter="" onFilter={vi.fn()} placeholder="Filter the pipeline" sort={{ key: 'title', desc: true }} onSort={onSort} onResetSort={vi.fn()} onPickOrder={vi.fn()} />,
    );
    const header = (key: string) => screen.getByTestId(`issue-sort-${key}`).closest('[role="columnheader"]')!;
    expect(header('title')).toHaveAttribute('aria-sort', 'descending');
    expect(header('rank')).toHaveAttribute('aria-sort', 'none');
    expect(header('age')).toHaveAttribute('aria-sort', 'none');
    fireEvent.click(screen.getByTestId('issue-sort-size'));
    expect(onSort).toHaveBeenCalledWith('size');
  });

  it('marks the active column ascending, and shows Back to pickup order only for a custom sort', () => {
    const onResetSort = vi.fn();
    const { rerender } = render(
      <IssueTableHead filter="" onFilter={vi.fn()} placeholder="Filter" sort={PICKUP_ORDER} onSort={vi.fn()} onResetSort={onResetSort} onPickOrder={vi.fn()} />,
    );
    expect(screen.getByTestId('issue-sort-rank').closest('[role="columnheader"]')).toHaveAttribute('aria-sort', 'ascending');
    expect(screen.queryByText('Back to pickup order')).toBeNull();
    rerender(<IssueTableHead filter="" onFilter={vi.fn()} placeholder="Filter" sort={{ key: 'id', desc: false }} onSort={vi.fn()} onResetSort={onResetSort} onPickOrder={vi.fn()} />);
    fireEvent.click(screen.getByText('Back to pickup order'));
    expect(onResetSort).toHaveBeenCalled();
  });

  it('offers the three orders by time, and picks one (PAN-7616)', () => {
    const onPickOrder = vi.fn();
    render(<IssueTableHead filter="" onFilter={vi.fn()} placeholder="Filter" sort={PICKUP_ORDER} onSort={vi.fn()} onResetSort={vi.fn()} onPickOrder={onPickOrder} />);
    const menu = screen.getByRole('combobox', { name: 'Sort issues' });
    for (const [label, sort] of [
      ['Longest in this state', { key: 'inState', desc: false }], ['Open the longest', { key: 'age', desc: true }], ['Newest first', { key: 'id', desc: true }],
    ] as const) {
      fireEvent.change(menu, { target: { value: screen.getByRole<HTMLOptionElement>('option', { name: label }).value } });
      expect(onPickOrder).toHaveBeenLastCalledWith(sort);
    }
  });

  it('the filter input reports its text', () => {
    const onFilter = vi.fn();
    render(<IssueTableHead filter="" onFilter={onFilter} placeholder="Filter" sort={PICKUP_ORDER} onSort={vi.fn()} onResetSort={vi.fn()} onPickOrder={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Filter issues by id or title'), { target: { value: 'zone' } });
    expect(onFilter).toHaveBeenCalledWith('zone');
  });
});
