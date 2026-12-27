/**
 * PAN-7110 WI-10: arrow keys, Home and End over the virtual conversation tree (FR-9, D-14).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConversationList, type Conversation } from '../ConversationList';
import { pageKeyTarget, treeKeyTarget, type ConversationFlatRow } from '../VirtualConversationRows';
import { queryRowByName, rowByName } from './threadRowFixture';

vi.mock('../../Settings/anywhere/machinesApi', () => ({
  MACHINES_QUERY_KEY: ['anywhere-machines'],
  loadMachines: async () => ({ links: [] }),
  setMachineHidden: async () => ({ status: 200, body: {} }),
}));
vi.mock('../../../lib/useDecisions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/useDecisions')>()),
  usePendingAgentRequestDecisions: () => ({ decisions: [], isFetched: true }),
  useConversationPendingInputRows: () => [],
}));
vi.mock('../../DialogProvider', () => ({
  DialogProvider: ({ children }: { children: React.ReactNode }) => children,
  useConfirm: () => vi.fn().mockResolvedValue(true),
  useAlert: () => vi.fn().mockResolvedValue(undefined),
}));

function conv(id: number, name: string, extra: Partial<Conversation> = {}): Conversation {
  return {
    id, name, tmuxSession: `conv-${name}`, status: 'ended', cwd: '/tmp/project', issueId: null,
    createdAt: new Date(Date.UTC(2026, 9, 19) + id * 60_000).toISOString(), endedAt: null, lastAttachedAt: null,
    sessionAlive: false, title: `Conversation ${name}`, ...extra,
  } as Conversation;
}

function renderList(rows: Conversation[], scrollParent = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['conversations'], rows);
  client.setQueryData(['registered-projects'], []);
  const list = (
    <QueryClientProvider client={client}>
      <ConversationList selectedConversation={null} onSelectConversation={vi.fn()} />
    </QueryClientProvider>
  );
  render(scrollParent ? <div data-testid="scroll-parent" style={{ overflowY: 'auto', height: 600 }}>{list}</div> : list);
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('treeKeyTarget', () => {
  const toggle = vi.fn();
  const rows: ConversationFlatRow[] = [
    { key: 'header', node: null, estimate: 28 },
    { key: 'a', node: null, estimate: 43, nav: { level: 1, expanded: true, toggle } },
    { key: 'a-lane', node: null, estimate: 40, nav: { level: 2, expanded: null, toggle } },
    { key: 'b', node: null, estimate: 43, nav: { level: 1, expanded: false, toggle } },
    { key: 'header-2', node: null, estimate: 28 },
    { key: 'c', node: null, estimate: 43, nav: { level: 1, expanded: null, toggle } },
  ];

  it('moves down and up over tree rows, skipping headers', () => {
    expect(treeKeyTarget(rows, 3, 'ArrowDown')).toBe(5);
    expect(treeKeyTarget(rows, 5, 'ArrowUp')).toBe(3);
    expect(treeKeyTarget(rows, 1, 'ArrowUp')).toBeNull();
    expect(treeKeyTarget(rows, 5, 'ArrowDown')).toBeNull();
  });

  it('goes to the first and last tree rows with Home and End', () => {
    expect(treeKeyTarget(rows, 3, 'Home')).toBe(1);
    expect(treeKeyTarget(rows, 1, 'End')).toBe(5);
  });

  it('Right opens a closed row, and on an open row goes to its deeper next row', () => {
    toggle.mockClear();
    expect(treeKeyTarget(rows, 3, 'ArrowRight')).toBe('toggled');
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(treeKeyTarget(rows, 1, 'ArrowRight')).toBe(2);
    expect(treeKeyTarget(rows, 5, 'ArrowRight')).toBeNull();
  });

  it('Left closes an open row, else goes to the nearest earlier higher row', () => {
    toggle.mockClear();
    expect(treeKeyTarget(rows, 1, 'ArrowLeft')).toBe('toggled');
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(treeKeyTarget(rows, 2, 'ArrowLeft')).toBe(1);
    expect(treeKeyTarget(rows, 5, 'ArrowLeft')).toBeNull();
  });

  it('ignores other keys and rows with no tree stop', () => {
    expect(treeKeyTarget(rows, 1, 'a')).toBeNull();
    expect(treeKeyTarget(rows, 0, 'ArrowDown')).toBeNull();
  });
});

describe('pageKeyTarget', () => {
  const nav = { level: 1, expanded: null, toggle: () => {} };
  const header = (key: string): ConversationFlatRow => ({ key, node: null, estimate: 28 });
  const row = (key: string, estimate = 40): ConversationFlatRow => ({ key, node: null, estimate, nav });
  // Indexes 0 and 4 are headers.
  const rows = [header('h'), row('a'), row('b'), row('c'), header('h2'), row('d'), row('e'), row('f')];

  it('goes one page down and up and skips headers', () => {
    // 148 px less the focused 40: b, c and the header fit, d does not.
    expect(pageKeyTarget(rows, 1, 1, 148)).toBe(3);
    expect(pageKeyTarget(rows, 3, 1, 148)).toBe(6);
    expect(pageKeyTarget(rows, 6, -1, 148)).toBe(3);
    // From a header, as from one of its buttons.
    expect(pageKeyTarget(rows, 4, 1, 148)).toBe(7);
  });

  it('stops at the first and last tree row', () => {
    expect(pageKeyTarget(rows, 3, 1, 1000)).toBe(7);
    expect(pageKeyTarget(rows, 5, -1, 1000)).toBe(1);
    expect(pageKeyTarget(rows, 7, 1, 148)).toBeNull();
    expect(pageKeyTarget(rows, 1, -1, 148)).toBeNull();
    expect(pageKeyTarget(rows, -1, 1, 148)).toBeNull();
  });

  it('moves at least one row when a row is taller than the page', () => {
    const tall = [row('a'), header('h'), row('b', 500), row('c')];
    expect(pageKeyTarget(tall, 0, 1, 148)).toBe(2);
    expect(pageKeyTarget(tall, 3, -1, 148)).toBe(2);
    expect(pageKeyTarget(tall, 0, 1, 0)).toBe(2);
  });
});

describe('ConversationList tree keys (PAN-7110 WI-10)', () => {
  it('End in a list of 300 conversations mounts the last row and focuses it', async () => {
    const rows = Array.from({ length: 300 }, (_, i) => conv(i + 1, `conv-${i}`, { title: `Conv ${i}` }));
    renderList(rows, true);
    const scroller = screen.getByTestId('scroll-parent');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 600 });
    // happy-dom reports no scroll height; the list's own height is what the scroller can scroll.
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () =>
      parseFloat((scroller.querySelector('[data-component="conversation-list-rows"] > div') as HTMLElement).style.height) });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this.dataset.component === 'conversation-list-rows' ? -scroller.scrollTop : 0;
      return { top, bottom: top + 600, left: 0, right: 300, width: 300, height: 600, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(scroller, 'scrollTo').mockImplementation((options: ScrollToOptions | number) => {
      scroller.scrollTop = typeof options === 'number' ? options : options.top ?? 0;
      queueMicrotask(() => fireEvent.scroll(scroller));
    });
    // The list is newest first, so the oldest conversation is last.
    const first = rowByName('conv-299');
    expect(queryRowByName('conv-0')).toBeNull();
    first.focus();
    fireEvent.keyDown(first, { key: 'End' });
    await waitFor(() => expect(rowByName('conv-0')).toHaveFocus());
    fireEvent.keyDown(rowByName('conv-0'), { key: 'Home' });
    await waitFor(() => expect(rowByName('conv-299')).toHaveFocus());
  });

  it('Right opens a closed member, then moves to its first child; Left on a lane goes to its launcher', () => {
    renderList([
      conv(1, 'launcher'),
      conv(2, 'lane-a', { parentConversationId: 1, laneKey: 'k-a', laneRole: 'builder', gauntletRun: 'run' }),
    ]);
    const launcher = rowByName('launcher');
    expect(launcher).toHaveAttribute('aria-expanded', 'false');
    launcher.focus();
    fireEvent.keyDown(launcher, { key: 'ArrowRight' });
    expect(rowByName('launcher')).toHaveAttribute('aria-expanded', 'true');
    expect(rowByName('lane-a')).toBeInTheDocument();
    fireEvent.keyDown(rowByName('launcher'), { key: 'ArrowRight' });
    expect(rowByName('lane-a')).toHaveFocus();
    fireEvent.keyDown(rowByName('lane-a'), { key: 'ArrowLeft' });
    expect(rowByName('launcher')).toHaveFocus();
    fireEvent.keyDown(rowByName('launcher'), { key: 'ArrowLeft' });
    expect(rowByName('launcher')).toHaveAttribute('aria-expanded', 'false');
  });

  it('Down and Up move between rows', () => {
    renderList([conv(1, 'older'), conv(2, 'newer')]);
    rowByName('newer').focus();
    fireEvent.keyDown(rowByName('newer'), { key: 'ArrowDown' });
    expect(rowByName('older')).toHaveFocus();
    fireEvent.keyDown(rowByName('older'), { key: 'ArrowUp' });
    expect(rowByName('newer')).toHaveFocus();
  });

  it('leaves keys in the rename input and on inner buttons to that control', () => {
    renderList([conv(1, 'older'), conv(2, 'newer')]);
    const kebab = within(rowByName('newer')).getByRole('button', { name: 'More actions for Conversation newer' });
    kebab.focus();
    const down = fireEvent.keyDown(kebab, { key: 'ArrowDown' });
    expect(down).toBe(true);
    expect(kebab).toHaveFocus();

    fireEvent.click(kebab);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByLabelText('Rename newer');
    act(() => input.focus());
    const keyEvent = fireEvent.keyDown(input, { key: 'Home' });
    expect(keyEvent).toBe(true);
    expect(input).toHaveFocus();
  });

  it('Page Down from a button inside a row moves to a row', () => {
    renderList([conv(1, 'older'), conv(2, 'newer')], true);
    Object.defineProperty(screen.getByTestId('scroll-parent'), 'clientHeight', { configurable: true, get: () => 600 });
    const kebab = within(rowByName('newer')).getByRole('button', { name: 'More actions for Conversation newer' });
    kebab.focus();
    expect(fireEvent.keyDown(kebab, { key: 'PageDown' })).toBe(false);
    expect(rowByName('older')).toHaveFocus();
  });

  it('leaves the rename field its keys', () => {
    renderList([conv(1, 'older'), conv(2, 'newer')], true);
    fireEvent.click(within(rowByName('newer')).getByRole('button', { name: 'More actions for Conversation newer' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByLabelText('Rename newer');
    act(() => input.focus());
    for (const key of ['PageDown', 'PageUp']) expect(fireEvent.keyDown(input, { key })).toBe(true);
    expect(input).toHaveFocus();
  });
});
