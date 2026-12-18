import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RightColumn,
  readSessionFeedSidebarOpen,
  SESSION_FEED_SIDEBAR_OPEN_STORAGE_KEY,
  SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY,
} from '../RightColumn';
import { ALL_PROJECTS_KEY, NO_PROJECT_KEY } from '../../CommandDeck/projectsData';

const scope = vi.hoisted(() => vi.fn(() => ({ projectIssueIds: ['PAN-1'], projectConvIdSet: new Set([42]) })));
vi.mock('../deck/useProjectScope', () => ({ useProjectScope: scope }));
vi.mock('../../sessionFeed/SessionFeedSidebar', () => ({
  SessionFeedSidebar: (props: {
    embedded: boolean; scopeSwitcher: boolean; onClose: () => void;
    projectScopeAvailable: boolean; projectIssueIds?: string[]; projectConversationIds?: Set<number>;
    onSelect?: unknown;
  }) => <div data-testid="feed-props"
    data-embedded={String(props.embedded)} data-switcher={String(props.scopeSwitcher)}
    data-project={String(props.projectScopeAvailable)}
    data-issues={props.projectIssueIds?.join(',') ?? ''}
    data-conversations={[...(props.projectConversationIds ?? [])].join(',')}
    data-select-override={String(props.onSelect !== undefined)}
  ><button onClick={props.onClose}>Close activity feed</button></div>,
}));

let narrow = false;
const listeners = new Set<() => void>();
const media = {
  get matches() { return narrow; },
  addEventListener: (_: string, listener: () => void) => { listeners.add(listener); },
  removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener); },
};
function setNarrow(value: boolean) {
  narrow = value;
  for (const listener of listeners) listener();
}
function drag(from: number, to: number) {
  const handle = screen.getByTestId('right-column-resize');
  fireEvent.pointerDown(handle, { pointerId: 1, clientX: from });
  fireEvent.pointerMove(window, { pointerId: 1, clientX: to });
  fireEvent.pointerUp(window, { pointerId: 1, clientX: to });
}

beforeEach(() => {
  narrow = false;
  listeners.clear();
  scope.mockClear();
  localStorage.removeItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY);
  localStorage.removeItem(SESSION_FEED_SIDEBAR_OPEN_STORAGE_KEY);
  vi.stubGlobal('matchMedia', () => media);
});
afterEach(() => vi.unstubAllGlobals());

describe('readSessionFeedSidebarOpen (PAN-6648)', () => {
  it.each([
    [null, true, false],
    [null, false, true],
    ['true', true, true],
    ['false', false, false],
    ['false', true, false],
    ['true', false, true],
    ['yes', true, false],
    ['yes', false, true],
  ] as const)('stored=%s narrow=%s -> %s', (stored, narrowValue, expected) => {
    setNarrow(narrowValue);
    if (stored !== null) localStorage.setItem(SESSION_FEED_SIDEBAR_OPEN_STORAGE_KEY, stored);
    expect(readSessionFeedSidebarOpen()).toBe(expected);
  });

  it('never writes the default to storage', () => {
    setNarrow(true);
    readSessionFeedSidebarOpen();
    expect(localStorage.getItem(SESSION_FEED_SIDEBAR_OPEN_STORAGE_KEY)).toBeNull();
  });
});

describe('RightColumn', () => {
  it('passes the same project scope as ActivityFeedTab and keeps feed navigation default', () => {
    const { rerender } = render(<RightColumn selectedProjectKey="overdeck" onClose={vi.fn()} />);
    expect(scope).toHaveBeenCalledWith('overdeck');
    const feed = screen.getByTestId('feed-props');
    expect(feed).toHaveAttribute('data-embedded', 'true');
    expect(feed).toHaveAttribute('data-switcher', 'true');
    expect(feed).toHaveAttribute('data-project', 'true');
    expect(feed).toHaveAttribute('data-issues', 'PAN-1');
    expect(feed).toHaveAttribute('data-conversations', '42');
    expect(feed).toHaveAttribute('data-select-override', 'false');
    for (const key of [null, NO_PROJECT_KEY, ALL_PROJECTS_KEY]) {
      rerender(<RightColumn selectedProjectKey={key} onClose={vi.fn()} />);
      expect(screen.getByTestId('feed-props')).toHaveAttribute('data-project', 'false');
      expect(screen.getByTestId('feed-props')).toHaveAttribute('data-issues', '');
    }
  });

  it('starts at 320, grows on leftward drag, clamps and saves the final width', () => {
    const first = render(<RightColumn selectedProjectKey={null} onClose={vi.fn()} />);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '320px' });
    drag(500, 400);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '420px' });
    expect(localStorage.getItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY)).toBe('420');
    drag(500, -500);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '640px' });
    drag(500, 1500);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '240px' });
    first.unmount();
    render(<RightColumn selectedProjectKey={null} onClose={vi.fn()} />);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '240px' });
  });

  it.each(['', 'oops', 'NaN', 'Infinity'])('falls back from invalid stored width %s', (stored) => {
    localStorage.setItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY, stored);
    render(<RightColumn selectedProjectKey={null} onClose={vi.fn()} />);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '320px' });
  });

  it.each([['100', '240px'], ['900', '640px']])('clamps finite stored width %s', (stored, expected) => {
    localStorage.setItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY, stored);
    render(<RightColumn selectedProjectKey={null} onClose={vi.fn()} />);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: expected });
  });

  it('stops drag on cancel and unmount', () => {
    const view = render(<RightColumn selectedProjectKey={null} onClose={vi.fn()} />);
    fireEvent.pointerDown(screen.getByTestId('right-column-resize'), { pointerId: 1, clientX: 500 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 450 });
    fireEvent.pointerCancel(window, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 0 });
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '370px' });
    expect(localStorage.getItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();
    fireEvent.pointerDown(screen.getByTestId('right-column-resize'), { pointerId: 2, clientX: 500 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 450 });
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '420px' });
    view.unmount();
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 0 });
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 0 });
    expect(localStorage.getItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();
  });

  it('uses a viewport-fitting drawer below 900 px and closes from overlay or feed', () => {
    const onClose = vi.fn();
    const view = render(<RightColumn selectedProjectKey={null} onClose={onClose} />);
    drag(500, 400);
    act(() => setNarrow(true));
    expect(screen.getByTestId('right-column')).toHaveClass('fixed', 'right-0', 'z-50');
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '420px' });
    expect(screen.getByTestId('right-column').style.maxWidth).toBe('100vw');
    expect(screen.queryByTestId('right-column-resize')).toBeNull();
    fireEvent.click(screen.getByTestId('right-column-overlay'));
    fireEvent.click(screen.getByRole('button', { name: 'Close activity feed' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    act(() => setNarrow(false));
    expect(screen.getByTestId('right-column')).toHaveClass('relative');
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '420px' });
    view.unmount();
  });

  it('ends an active drag when the panel enters drawer mode', () => {
    render(<RightColumn selectedProjectKey={null} onClose={vi.fn()} />);
    fireEvent.pointerDown(screen.getByTestId('right-column-resize'), { pointerId: 1, clientX: 500 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 450 });
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '370px' });

    act(() => setNarrow(true));
    expect(screen.queryByTestId('right-column-resize')).toBeNull();
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 300 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 300 });
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '370px' });
    expect(localStorage.getItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();

    act(() => setNarrow(false));
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '370px' });
  });

  it('guards new storage reads and writes while the existing feed is mocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('unavailable'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('unavailable'); });
    expect(readSessionFeedSidebarOpen()).toBe(true);
    render(<RightColumn selectedProjectKey={null} onClose={vi.fn()} />);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '320px' });
    drag(500, 450);
    setNarrow(true);
    expect(readSessionFeedSidebarOpen()).toBe(false);
    vi.restoreAllMocks();
  });
});
