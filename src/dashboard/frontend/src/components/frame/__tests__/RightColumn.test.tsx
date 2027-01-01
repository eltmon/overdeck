import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RightColumn,
  readSessionFeedSidebarOpen,
  SESSION_FEED_SIDEBAR_OPEN_STORAGE_KEY,
  SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY,
} from '../RightColumn';
import { ALL_PROJECTS_KEY, NO_PROJECT_KEY } from '../../CommandDeck/projectsData';
import {
  LEFT_COLUMN_COLLAPSED_KEY, LEFT_COLUMN_WIDTH_KEY, LEFT_MENU_OPEN_KEY, fitSidePanel, savedLeftColumnWidth,
} from '../sidePanelFit';

vi.mock('../../sessionFeed/SessionFeedSidebar', () => ({
  SessionFeedSidebar: (props: { selectedProjectKey: string | null; onClose: () => void }) => (
    <div data-testid="feed-props" data-project={String(props.selectedProjectKey)}><button onClick={props.onClose}>Close activity feed</button></div>
  ),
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
    vi.stubGlobal('innerWidth', 1280);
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
  it('hands the selected project to the same feed the Activity page mounts', () => {
    const { rerender } = render(<RightColumn selectedProjectKey="overdeck" onClose={vi.fn()} />);
    expect(screen.getByTestId('feed-props')).toHaveAttribute('data-project', 'overdeck');
    for (const key of [null, NO_PROJECT_KEY, ALL_PROJECTS_KEY]) {
      rerender(<RightColumn selectedProjectKey={key} onClose={vi.fn()} />);
      expect(screen.getByTestId('feed-props')).toHaveAttribute('data-project', String(key));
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

  it('the arrow keys on the handle save a step (PAN-8431)', () => {
    localStorage.setItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY, '320');
    render(<RightColumn selectedProjectKey="p" onClose={vi.fn()} />);
    const handle = screen.getByRole('separator', { name: 'Resize activity feed' });
    expect(handle.tabIndex).toBe(0);
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(screen.getByTestId('right-column').style.width).toBe('336px');
    expect(localStorage.getItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY)).toBe('336');
    fireEvent.keyDown(handle, { key: 'End' });
    expect(localStorage.getItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY)).toBe('640');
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

  it('takes the focus as a drawer and closes once on Escape (PAN-7073)', () => {
    const onClose = vi.fn();
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    setNarrow(true);
    render(<RightColumn selectedProjectKey={null} onClose={onClose} />);
    expect(document.activeElement).toBe(screen.getByTestId('right-column'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    opener.remove();
  });

  it('does not move the focus or close on Escape while inline (PAN-7073)', () => {
    const onClose = vi.fn();
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    render(<RightColumn selectedProjectKey={null} onClose={onClose} />);
    expect(document.activeElement).toBe(opener);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('guards new storage reads and writes while the existing feed is mocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('unavailable'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('unavailable'); });
    vi.stubGlobal('innerWidth', 1280);
    expect(readSessionFeedSidebarOpen()).toBe(true);
    render(<RightColumn selectedProjectKey={null} onClose={vi.fn()} />);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '320px' });
    drag(500, 450);
    setNarrow(true);
    expect(readSessionFeedSidebarOpen()).toBe(false);
    vi.restoreAllMocks();
  });
});

describe('fitSidePanel (PAN-6977)', () => {
  it.each([
    [0, 320, false, 320],
    [760, 320, false, 280],
    [719, 320, true, 320],
    [720, 320, false, 240],
    [300, 640, true, 300],
  ] as const)('host=%s saved=%s -> overlay=%s width=%s', (host, saved, overlay, width) => {
    expect(fitSidePanel({ host, saved, min: 240, neighbourMin: 480 })).toEqual({ overlay, width });
  });
});

describe('savedLeftColumnWidth (PAN-6977)', () => {
  afterEach(() => {
    localStorage.removeItem(LEFT_COLUMN_WIDTH_KEY);
    localStorage.removeItem(LEFT_COLUMN_COLLAPSED_KEY);
    localStorage.removeItem(LEFT_MENU_OPEN_KEY);
  });

  it('is the menu and the list column together (PAN-7480 D-2)', () => {
    vi.stubGlobal('innerWidth', 1600);
    expect(savedLeftColumnWidth()).toBe(52 + 350);
    localStorage.setItem(LEFT_COLUMN_WIDTH_KEY, '264');
    expect(savedLeftColumnWidth()).toBe(52 + 264);
    localStorage.setItem(LEFT_MENU_OPEN_KEY, 'true');
    expect(savedLeftColumnWidth()).toBe(204 + 264);
    localStorage.setItem(LEFT_COLUMN_WIDTH_KEY, '640');
    expect(savedLeftColumnWidth()).toBe(204 + 480);
  });

  it('is the menu alone while the lists are folded away', () => {
    localStorage.setItem(LEFT_COLUMN_COLLAPSED_KEY, 'true');
    localStorage.setItem(LEFT_COLUMN_WIDTH_KEY, '480');
    expect(savedLeftColumnWidth()).toBe(52);
    localStorage.setItem(LEFT_MENU_OPEN_KEY, 'true');
    expect(savedLeftColumnWidth()).toBe(204);
  });

  it('leaves the page 480 px of the window', () => {
    vi.stubGlobal('innerWidth', 900);
    localStorage.setItem(LEFT_COLUMN_WIDTH_KEY, '480');
    expect(savedLeftColumnWidth()).toBe(420);
  });
});

describe('RightColumn page floor (PAN-6977)', () => {
  function renderInHost(hostWidth: number) {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const width = this.dataset.testid === 'page-host' ? hostWidth : 0;
      return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    return render(<div data-testid="page-host"><RightColumn selectedProjectKey={null} onClose={vi.fn()} /></div>);
  }
  afterEach(() => vi.restoreAllMocks());

  it('shrinks inline to leave the page 480 px of a 760 px host', () => {
    renderInHost(760);
    expect(screen.getByTestId('right-column')).toHaveClass('relative');
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '280px' });
    expect(screen.queryByTestId('right-column-overlay')).toBeNull();
  });

  it('becomes a fixed drawer with its overlay in a 600 px host of a wide window', () => {
    renderInHost(600);
    expect(screen.getByTestId('right-column')).toHaveClass('fixed', 'right-0', 'z-50');
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '320px' });
    expect(screen.getByTestId('right-column-overlay')).toBeInTheDocument();
    expect(screen.queryByTestId('right-column-resize')).toBeNull();
  });

  it('saves the dragged width between 240 and 640 px in a wide host', () => {
    renderInHost(1400);
    drag(500, 400);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '420px' });
    expect(localStorage.getItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY)).toBe('420');
    drag(500, -500);
    expect(screen.getByTestId('right-column')).toHaveStyle({ width: '640px' });
    expect(localStorage.getItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY)).toBe('640');
    drag(500, 1500);
    expect(localStorage.getItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY)).toBe('240');
  });

  it('starts closed with no saved value where the page would get less than 480 px', () => {
    vi.stubGlobal('innerWidth', 1121);
    expect(readSessionFeedSidebarOpen()).toBe(false);
    vi.stubGlobal('innerWidth', 1122);
    expect(readSessionFeedSidebarOpen()).toBe(true);
  });
});
