import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import type { DerivedIssueState } from '../../../types';
import { BookList } from '../BookList';
import type { OrderBookView } from '../types';

const at = '2026-11-22T12:00:00.000Z';

function book(id: string, overrides: Partial<OrderBookView> = {}, issueCount = 2): OrderBookView {
  const items = Array.from({ length: issueCount }, (_, index) => ({
    issue: `PAN-${id.length * 100 + index}`, lane: 'A' as const, order: index + 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator',
  }));
  const { landed } = overrides.progress ?? { landed: 0 };
  const progressItems = items.map((item, index) => ({ issue: item.issue, closed: index < landed, parked: false, terminal: index < landed }));
  const { progress, ...rest } = overrides;
  return {
    id, name: `Book ${id}`, status: 'ready', phase: 'queued', queuePosition: 2, finished: false,
    settings: { laneAConcurrency: 2, posture: 'open' }, items, createdAt: at, updatedAt: at,
    progress: { total: items.length, landed: 0, drained: false, items: progressItems, ...progress },
    ...rest,
  };
}

function renderList(books: OrderBookView[]) {
  return render(<BookList books={books} selectedKey={null} onSelect={vi.fn()} onCreate={vi.fn(async () => {})} creating={false} onCreatingChange={vi.fn()} />);
}

describe('BookList', () => {
  it('groups books under Active, Queued, Drafts and a collapsed Archived', () => {
    renderList([
      book('draft', { status: 'draft', phase: 'draft', queuePosition: null }),
      book('active', { phase: 'active', queuePosition: 1 }),
      book('queued'),
      book('old', { status: 'complete', phase: 'archived', queuePosition: null }),
    ]);
    const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    expect(headings).toEqual(['Active', 'Queued', 'Drafts', '▸ Archived (1)']);
    expect(screen.queryByText('Book old')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '▸ Archived (1)' }));
    expect(screen.getByText('Book old')).toBeInTheDocument();
  });

  it('shows No book is queued when no book is active', () => {
    renderList([book('draft', { status: 'draft', phase: 'draft', queuePosition: null })]);
    expect(screen.getByText('No book is queued, so the Flywheel follows the backlog.')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Queued' })).toBeNull();
  });

  it('lists a finished queued book after the numbered queued books without a position', () => {
    renderList([
      book('active', { phase: 'active', queuePosition: 1 }),
      book('second', { queuePosition: 2 }),
      book('done', { queuePosition: null, finished: true }),
      book('third', { queuePosition: 3 }),
    ]);
    const order = [...document.querySelectorAll('[data-book]')].map((el) => el.getAttribute('data-book'));
    expect(order).toEqual(['active', 'second', 'third', 'done']);
    const row = (id: string) => within(document.querySelector(`[data-book="${id}"]`) as HTMLElement);
    expect(row('done').queryByText(/^#\d+$/)).toBeNull();
  });

  it('says every queued book has finished when no book is active but finished books are queued', () => {
    renderList([
      book('done', { queuePosition: null, finished: true }),
    ]);
    expect(screen.getByText('Every queued book has finished, so the Flywheel follows the backlog.')).toBeInTheDocument();
    expect(screen.queryByText('No book is queued, so the Flywheel follows the backlog.')).toBeNull();
  });

  it('shows the meta line for each phase', () => {
    renderList([
      book('active', { phase: 'active', queuePosition: 1, settings: { laneAConcurrency: 2, posture: 'drain' }, progress: { total: 4, landed: 1, drained: false } }, 4),
      book('queued', { queuePosition: 2 }, 4),
      book('done', { queuePosition: 3, finished: true, progress: { total: 3, landed: 3, drained: true } }, 3),
      book('draft', { status: 'draft', phase: 'draft', queuePosition: null, validation: { blocks: [{ code: 'x', issue: 'PAN-1', message: 'm' }, { code: 'y', issue: 'PAN-2', message: 'm' }], warns: [] } }, 1),
    ]);
    const row = (id: string) => within(document.querySelector(`[data-book="${id}"]`) as HTMLElement);
    expect(row('active').getByText('1 of 4 landed · paused')).toBeInTheDocument();
    expect(row('queued').getByText('Queued · 4 issues')).toBeInTheDocument();
    expect(row('queued').getByText('#2')).toBeInTheDocument();
    expect(row('done').getByText('Finished · all 3 landed')).toBeInTheDocument();
    expect(row('draft').getByText('Draft · 1 issue · 2 to fix')).toBeInTheDocument();
  });

  describe('what is left of a book (PAN-7627)', () => {
    const facts = (landed: number, total: number, last: { parked?: boolean; abandoned?: boolean } = {}) => {
      const items = book('x', {}, total).items.map((item, index) => {
        const isLast = index === total - 1 && (last.parked || last.abandoned);
        const closed = isLast ? last.abandoned === true : index < landed;
        return { issue: item.issue, closed, parked: isLast ? last.parked === true : false, terminal: closed || last.parked === true, ...(isLast && last.abandoned ? { abandoned: true } : {}) };
      });
      return { total, landed, drained: false, items };
    };
    const draft = { status: 'draft', phase: 'draft', queuePosition: null } as const;
    const block = { blocks: [{ code: 'issue-abandoned', issue: 'PAN-1', message: 'm' }], warns: [] };

    afterEach(() => useDashboardStore.setState({ derivedIssueStateByIssueId: {} } as never));

    it.each([
      ['a finished draft', { ...draft, progress: facts(9, 9) }, 9, 'Finished · all 9 landed'],
      ['a finished draft with a parked issue', { ...draft, progress: facts(8, 9, { parked: true }) }, 9, 'Finished · 8 of 9 landed'],
      ['a partly finished draft', { ...draft, progress: facts(5, 8) }, 8, 'Draft · 3 of 8 still to do'],
      ['a partly finished draft with a problem', { ...draft, validation: block, progress: facts(2, 4, { abandoned: true }) }, 4, 'Draft · 1 of 4 still to do · 1 to fix'],
      ['a draft with only a problem left', { ...draft, validation: block, progress: facts(3, 4, { abandoned: true }) }, 4, 'Draft · 3 of 4 landed · 1 to fix'],
      ['an untouched draft', { ...draft, progress: facts(0, 4) }, 4, 'Draft · 4 issues'],
      ['a finished queued book with an abandoned issue', { finished: true, queuePosition: null, progress: facts(2, 3, { abandoned: true }) }, 3, 'Finished · 2 of 3 landed'],
    ])('%s', (_name, overrides, count, text) => {
      renderList([book('x', overrides, count)]);
      expect(screen.getByText(text)).toBeInTheDocument();
    });

    const warn = { blocks: [], warns: [{ code: 'foreign-project', issue: 'PAN-1', message: 'm' }] };
    const checked = { blocks: [], warns: [] };

    it.each([
      ['a ready draft', { ...draft, validation: checked, progress: facts(0, 9) }, 9, 'Draft · ready to queue · 9 issues'],
      ['a ready draft that is partly done', { ...draft, validation: checked, progress: facts(5, 8) }, 8, 'Draft · ready to queue · 3 of 8 still to do'],
      ['a draft with warnings only', { ...draft, validation: warn, progress: facts(0, 1) }, 1, 'Draft · ready to queue · 1 issue'],
      ['a draft with problems', { ...draft, validation: block, progress: facts(0, 9) }, 9, 'Draft · 9 issues · 1 to fix'],
      ['a draft that was not checked', { ...draft, progress: facts(0, 9) }, 9, 'Draft · 9 issues'],
      ['an empty draft', { ...draft, validation: checked, progress: facts(0, 0) }, 0, 'Draft · 0 issues'],
    ])('%s (PAN-7687)', (_name, overrides, count, text) => {
      renderList([book('x', overrides, count)]);
      expect(document.querySelector('[data-book="x"]')).toHaveTextContent(new RegExp(`^Book x${text}$`));
      const tag = screen.queryByText('ready to queue');
      if (text.includes('ready to queue')) expect(tag).toHaveClass('badge-bg-warning');
      else expect(tag).toBeNull();
    });

    const headings = () => screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    /** The heading above a book. */
    const headingOf = (id: string) => {
      let element = document.querySelector(`[data-book="${id}"]`)?.previousElementSibling;
      while (element && element.tagName !== 'H2') element = element.previousElementSibling;
      return element?.textContent;
    };

    // `facts` has the issues of a book with a name of one letter.
    it('stands under Finished, between Drafts and Archived (PAN-7734)', () => {
      renderList([
        book('l', { ...draft, progress: facts(9, 9) }, 9),
        book('o', { ...draft, progress: facts(0, 2) }),
        book('p', { ...draft, validation: block, progress: facts(2, 2) }),
        book('q', { finished: true, queuePosition: null, progress: facts(2, 2) }),
        book('old', { status: 'complete', phase: 'archived', queuePosition: null }),
      ]);
      expect(headings()).toEqual(['Active', 'Drafts', 'Finished', '▸ Archived (1)']);
      expect(['l', 'o', 'p', 'q'].map(headingOf)).toEqual(['Finished', 'Drafts', 'Drafts', 'Finished']);
      expect(screen.getByText('Every queued book has finished, so the Flywheel follows the backlog.')).toBeInTheDocument();
    });

    it('a finished draft is no queued book, and an active one stays where it is (PAN-7734)', () => {
      const { unmount } = renderList([book('l', { ...draft, progress: facts(9, 9) }, 9)]);
      expect(screen.getByText('No book is queued, so the Flywheel follows the backlog.')).toBeInTheDocument();
      unmount();
      renderList([book('a', { phase: 'active', queuePosition: 1, finished: true, progress: facts(2, 2) })]);
      expect(headings()).toEqual(['Active']);
      expect(screen.getByText('Finished · all 2 landed')).toBeInTheDocument();
    });

    it('counts a merged issue that is still open in the tracker as landed', () => {
      useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-101': { issueId: 'PAN-101', state: 'merged' } as DerivedIssueState } } as never);
      renderList([book('x', { ...draft, progress: facts(1, 2) })]);
      expect(screen.getByText('Finished · all 2 landed')).toBeInTheDocument();
      expect(headingOf('x')).toBe('Finished');
    });
  });
});
