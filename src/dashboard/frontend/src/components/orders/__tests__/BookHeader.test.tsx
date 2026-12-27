import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { toast } from 'sonner';

import { useDashboardStore } from '../../../lib/store';
import type { DerivedIssueState } from '../../../types';
import { BookHeader } from '../BookHeader';
import type { OrderBookView } from '../types';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const at = '2026-11-22T12:00:00.000Z';

function book(overrides: Partial<OrderBookView> = {}): OrderBookView {
  return {
    id: 'book-1', name: 'Workflow redesign', status: 'ready', phase: 'active', queuePosition: 1, finished: false,
    settings: { laneAConcurrency: 2, posture: 'open' }, items: [], createdAt: at, updatedAt: at,
    progress: { total: 2, landed: 1, drained: false },
    validation: { blocks: [], warns: [] },
    ...overrides,
  };
}

function stubFetch(response: unknown = book()) {
  const fetchMock = vi.fn(async () => Response.json(response));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function lastBody(fetchMock: ReturnType<typeof vi.fn>): unknown {
  const call = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
  return JSON.parse(String(call[1].body));
}

afterEach(() => vi.unstubAllGlobals());

describe('BookHeader', () => {
  it('disables Queue book while the draft has blocking findings', () => {
    render(<BookHeader
      book={book({ status: 'draft', phase: 'draft', queuePosition: null, validation: { blocks: [{ code: 'issue-not-open', issue: 'PAN-1', message: 'PAN-1 could not be found.' }], warns: [] } })}
      flywheelRunning
    />);
    const queue = screen.getByRole('button', { name: 'Queue book' });
    expect(queue).toBeDisabled();
    expect(queue).toHaveAttribute('title', 'Fix the problems below first');
    expect(screen.getByText('Draft')).toBeInTheDocument();
    expect(screen.getByText('Nothing starts from a draft. Queue it when the list is right.')).toBeInTheDocument();
  });

  describe('what is left of a draft (PAN-7627)', () => {
    const howToStart = 'Nothing starts from a draft. Queue it when the list is right.';
    const block = { code: 'issue-abandoned', issue: 'PAN-1', message: 'PAN-1 was closed without its work being done.' };

    function draft(facts: string, blocks: Array<typeof block> = []): OrderBookView {
      // One letter per issue: l landed, p parked, a abandoned, o open.
      const progress = [...facts].map((fact, index) => ({
        issue: `PAN-${index + 1}`, closed: fact === 'l' || fact === 'a', parked: fact === 'p', terminal: fact !== 'o',
        ...(fact === 'a' ? { abandoned: true } : {}),
      }));
      return book({
        status: 'draft', phase: 'draft', queuePosition: null, validation: { blocks, warns: [] },
        items: progress.map(({ issue }, index) => ({ issue, lane: 'A', order: index + 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator' })),
        progress: { total: facts.length, landed: [...facts].filter((fact) => fact === 'l').length, drained: !facts.includes('o'), items: progress },
      });
    }
    const queueButton = () => screen.queryByRole('button', { name: 'Queue book' });

    afterEach(() => useDashboardStore.setState({ derivedIssueStateByIssueId: {} } as never));

    it('a finished draft shows Finished and Archive in place of Queue book', async () => {
      const fetchMock = stubFetch();
      render(<BookHeader book={draft('lllllllll')} flywheelRunning />);
      expect(screen.getByText('Finished')).toHaveClass('text-success-foreground');
      expect(screen.getByText('All 9 landed. Nothing left to start.')).toBeInTheDocument();
      expect(queueButton()).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
      await waitFor(() => expect(lastBody(fetchMock)).toEqual({ status: 'complete' }));
    });

    it('a finished draft with a parked issue does not say that all landed', () => {
      render(<BookHeader book={draft('llp')} flywheelRunning />);
      expect(screen.getByText('Finished')).toBeInTheDocument();
      expect(screen.getByText('2 of 3 landed. Nothing left to start.')).toBeInTheDocument();
    });

    it('a partly finished draft says what is left and can be queued', () => {
      render(<BookHeader book={draft('lllllooo')} flywheelRunning />);
      expect(screen.getByText('Draft')).toBeInTheDocument();
      expect(screen.getByText(`3 of 8 still to do. ${howToStart}`)).toBeInTheDocument();
      expect(queueButton()).toBeEnabled();
    });

    it('an untouched draft keeps its text', () => {
      render(<BookHeader book={draft('oo')} flywheelRunning />);
      expect(screen.getByText(howToStart)).toBeInTheDocument();
      expect(queueButton()).toBeEnabled();
    });

    it('a problem wins over finished', () => {
      const { rerender } = render(<BookHeader book={draft('all', [block])} flywheelRunning />);
      expect(screen.getByText('Draft')).toBeInTheDocument();
      expect(screen.getByText('2 of 3 landed. Nothing left to start.')).toBeInTheDocument();
      expect(queueButton()).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();

      rerender(<BookHeader book={draft('alo', [block])} flywheelRunning />);
      expect(screen.getByText('1 of 3 still to do.')).toBeInTheDocument();
    });

    it('counts a merged issue that is still open in the tracker as landed', () => {
      useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-2': { issueId: 'PAN-2', state: 'merged' } as DerivedIssueState } } as never);
      render(<BookHeader book={draft('lo')} flywheelRunning />);
      expect(screen.getByText('All 2 landed. Nothing left to start.')).toBeInTheDocument();
    });

    it('a finished queued book does not say that every issue landed when one was abandoned', () => {
      render(<BookHeader book={{ ...draft('la'), status: 'ready', phase: 'queued', finished: true }} flywheelRunning />);
      expect(screen.getByText('1 of 2 landed. Nothing left to start. The Flywheel skips this book. Archive it to tidy the list.')).toBeInTheDocument();
    });
  });

  it('shows the actions for each phase', async () => {
    const fetchMock = stubFetch();
    const { rerender } = render(<BookHeader book={book({ phase: 'queued', queuePosition: 2 })} activeBookName="Hardening" flywheelRunning />);
    expect(screen.getByText('Queued · #2')).toBeInTheDocument();
    expect(screen.getByText('Waits behind "Hardening". It becomes active when the books ahead of it finish, are archived, or are moved back to draft.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Move back to draft' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastBody(fetchMock)).toEqual({ status: 'draft' });

    rerender(<BookHeader book={book({ phase: 'queued', queuePosition: 2, finished: true })} flywheelRunning />);
    expect(screen.getByText('Finished')).toBeInTheDocument();
    expect(screen.getByText('Every issue has landed. The Flywheel skips this book. Archive it to tidy the list.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(lastBody(fetchMock)).toEqual({ status: 'complete' }));

    rerender(<BookHeader book={book({ status: 'complete', phase: 'archived', queuePosition: null })} flywheelRunning />);
    expect(screen.getByText('Archived')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Add issues' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Restore as draft' }));
    await waitFor(() => expect(lastBody(fetchMock)).toEqual({ status: 'draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    const menu = screen.getByRole('menu', { name: 'Book actions' });
    expect(within(menu).queryByRole('menuitem', { name: 'Archive' })).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: 'Copy book ID for the CLI' })).toBeInTheDocument();
  });

  it('reports a refused change through onError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Order book book-1 cannot be restored: PAN-1 already belongs to order book b2' }, { status: 409 })));
    const onError = vi.fn();
    render(<BookHeader book={book({ status: 'complete', phase: 'archived', queuePosition: null })} flywheelRunning onError={onError} />);
    fireEvent.click(screen.getByRole('button', { name: 'Restore as draft' }));
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Order book book-1 cannot be restored: PAN-1 already belongs to order book b2'));
  });

  it('renames a book inline', async () => {
    const fetchMock = stubFetch();
    render(<BookHeader book={book()} flywheelRunning onBookChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Workflow redesign' }));
    fireEvent.change(screen.getByLabelText('Book name'), { target: { value: 'Ignored' } });
    fireEvent.keyDown(screen.getByLabelText('Book name'), { key: 'Escape' });
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Workflow redesign' }));
    fireEvent.change(screen.getByLabelText('Book name'), { target: { value: 'Workflow redesign, part 2' } });
    fireEvent.keyDown(screen.getByLabelText('Book name'), { key: 'Enter' });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(lastBody(fetchMock)).toEqual({ name: 'Workflow redesign, part 2' });
  });

  it('pauses pickup with a reason and resumes it', async () => {
    const fetchMock = stubFetch();
    render(<BookHeader book={book()} flywheelRunning />);
    fireEvent.click(screen.getByRole('button', { name: 'Pause pickup' }));
    const block = screen.getByLabelText('Pause pickup');
    expect(within(block).getByText('Work already running will finish. Nothing new starts from this book until you resume.')).toBeInTheDocument();
    expect(within(block).getByLabelText('Reason')).toHaveValue('Operator paused new pickup.');
    fireEvent.change(within(block).getByLabelText('Reason'), { target: { value: 'release freeze' } });
    fireEvent.click(within(block).getByRole('button', { name: 'Pause pickup' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastBody(fetchMock)).toEqual({ settings: { posture: 'drain', postureReason: 'release freeze' } });
  });

  // PAN-6057 preflight-orders.ac3
  it('toasts every warning a successful start returns', async () => {
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => 1);
    stubFetch({ ok: true, runId: 'conv-1', warnings: [
      { code: 'missing-prd', issue: 'PAN-2', message: 'PAN-2 has no PRD' },
      { code: 'headroom', issue: '', message: 'Headroom: Claude weekly limit at 84%. The run starts anyway.' },
    ] });
    const onStarted = vi.fn();
    render(<BookHeader book={book()} flywheelRunning={false} onStarted={onStarted} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start Flywheel' }));
    await waitFor(() => expect(onStarted).toHaveBeenCalledWith('conv-1'));
    expect(warning.mock.calls.map(([message]) => message)).toEqual([
      'PAN-2 has no PRD',
      'Headroom: Claude weekly limit at 84%. The run starts anyway.',
    ]);
    warning.mockRestore();
  });

  it('shows Start Flywheel only when the Flywheel is stopped', async () => {
    const fetchMock = stubFetch({ ok: true, runId: 'conv-1', warnings: [] });
    const onStarted = vi.fn();
    const { rerender } = render(<BookHeader book={book()} flywheelRunning={false} onStarted={onStarted} />);
    expect(screen.getByText('This book is next, but the Flywheel is stopped.')).toBeInTheDocument();
    for (const name of ['Pause pickup', 'Move back to draft', '+ Add issues']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Start Flywheel' }));
    await waitFor(() => expect(onStarted).toHaveBeenCalledWith('conv-1'));
    expect(fetchMock).toHaveBeenCalledWith('/api/orders/book-1/start', expect.objectContaining({ method: 'POST' }));

    rerender(<BookHeader book={book()} flywheelRunning />);
    expect(screen.queryByRole('button', { name: 'Start Flywheel' })).toBeNull();
    expect(screen.getByText(/The Flywheel works from this book\. Its issues are cleared to start, and/)).toBeInTheDocument();
    expect(screen.getByText('pan start')).toHaveClass('font-mono');

    rerender(<BookHeader book={book({ settings: { laneAConcurrency: 2, posture: 'drain' } })} flywheelRunning />);
    expect(screen.getByText('Active · pickup paused')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause pickup' })).toBeNull();
  });
});
