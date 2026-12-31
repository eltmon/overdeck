/** PAN-8036: "Merge policy": the filters of Work, the hover card of the number, and the words of the issue. */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../lib/store';
import { MergePolicySection } from './MergePolicySection';
import { renderWithClient } from './train/__tests__/fixtures';

const issue = (identifier: string, title?: string) => ({ id: identifier, identifier, title, status: 'In Progress', state: 'in_progress', priority: 2, labels: [], url: `https://example.test/${identifier}`, createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z' });

beforeEach(() => {
  useDashboardStore.setState({
    bootstrapComplete: true,
    issuesRaw: [issue('PAN-1', 'Fix the login'), issue('PAN-2', 'Faster board'), issue('MIN-3', 'Login by phone'), issue('PAN-5', 'Merged')],
    agentsById: {}, backendPanesById: {},
    derivedIssueStateByIssueId: {
      'PAN-2': { issueId: 'PAN-2', state: 'working', attention: [] },
      'PAN-1': { issueId: 'PAN-1', state: 'changes-requested', attention: [], pr: { url: 'https://github.com/a/b/pull/1', number: 1, reviewState: 'changes-requested', checks: 'green', mergeable: true } },
      'MIN-3': { issueId: 'MIN-3', state: 'in-review', attention: [], pr: { url: 'https://github.com/a/c/pull/3', number: 3, reviewState: 'none', checks: 'green', mergeable: true } },
      'PAN-4': { issueId: 'PAN-4', state: 'working', attention: [] },
      'PAN-5': { issueId: 'PAN-5', state: 'merged', attention: [] },
    },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/registered-projects') return Response.json([{ key: 'overdeck', name: 'overdeck', path: '/p/o', linearTeam: 'PAN' }, { key: 'myn', name: 'mind-your-now', path: '/p/m', linearTeam: 'MIN' }]);
    if (url === '/api/merge-train/auto-merge') return Response.json({ issues: [{ issueId: 'PAN-1', autoMerge: true }, { issueId: 'PAN-2', autoMerge: false }, { issueId: 'MIN-3', autoMerge: false }] });
    if (url === '/api/conversations') return Response.json([]);
    return Response.json({});
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const section = () => screen.getByRole('region', { name: 'Merge policy' });
const rows = () => within(section()).getAllByRole('listitem').map((row) => row.getAttribute('data-issue-id'));
const counts = () => section().querySelector('button')!.textContent;

describe('MergePolicySection', () => {
  it('lists every issue in flight with its counts', async () => {
    renderWithClient(<MergePolicySection />);
    await waitFor(() => expect(counts()).toContain('1 auto · 2 hold · 4 active'));
    expect(rows()).toEqual(['MIN-3', 'PAN-1', 'PAN-2', 'PAN-4']);
  });

  it.each<[string, { project?: string | null; query?: string }, string[], string]>([
    ['the project', { project: 'overdeck' }, ['PAN-1', 'PAN-2', 'PAN-4'], '1 auto · 1 hold · 3 active'],
    ['the search in the title', { project: null, query: ' LOGIN ' }, ['MIN-3', 'PAN-1'], '1 auto · 1 hold · 2 active'],
    ['the search in the number', { query: 'pan-4' }, ['PAN-4'], '0 auto · 0 hold · 1 active'],
    ['both', { project: 'myn', query: 'login' }, ['MIN-3'], '0 auto · 1 hold · 1 active'],
  ])('follows %s, and so do the counts', async (_name, props, ids, text) => {
    renderWithClient(<MergePolicySection {...props} />);
    await waitFor(() => expect(counts()).toContain(text));
    expect(rows()).toEqual(ids);
  });

  it('is away when nothing matches', async () => {
    renderWithClient(<MergePolicySection query="no such issue" />);
    expect(screen.queryByRole('region', { name: 'Merge policy' })).toBeNull();
  });

  it('shows the words of the issue, and the number where it has no title', () => {
    renderWithClient(<MergePolicySection />);
    const [, first, , untitled] = within(section()).getAllByRole('listitem');
    expect(within(first!).getByTestId('issue-state-words')).toHaveTextContent('Changes requested');
    expect(within(untitled!).getAllByRole('link').map((link) => link.textContent)).toEqual(['PAN-4', 'PAN-4']);
  });

  it('opens the hover card on the number', () => {
    vi.useFakeTimers();
    renderWithClient(<MergePolicySection />);
    const number = within(section()).getByRole('link', { name: 'PAN-1' });
    fireEvent.pointerEnter(number.parentElement!, { pointerType: 'mouse' });
    fireEvent.mouseEnter(number.parentElement!);
    act(() => { vi.advanceTimersByTime(400); });
    expect(document.querySelector('[data-component="issue-peek"]')).toHaveTextContent('PAN-1');
  });
});
