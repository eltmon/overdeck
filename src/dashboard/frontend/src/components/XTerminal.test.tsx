import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { PATIENT_WINDOW_MS } from '../lib/terminalReconnectPolicy';
import { ensureDashboardSession } from '../lib/wsTransport';
import { DashboardSessionUnauthorizedError } from '../lib/dashboardSessionError';
import { BUILTIN_COLOR_THEMES, type ColorTheme } from '@overdeck/contracts';
import { useTheme } from '../hooks/useTheme';
import { useColorTheme } from '../hooks/useColorTheme';
import { useDesignLanguage } from '../hooks/useDesignLanguage';
import { TerminalTextAddon } from './terminal/TerminalTextAddon';
import { XTerminal } from './XTerminal';
import { useKeptTerminal } from '../lib/useKeptTerminal';

// XTerminal awaits the session mint before opening a socket (PAN-1166 W8).
// Resolve by default so the existing WebSocket-focused tests below need no
// changes; the session-mint describe block below overrides per case.
vi.mock('../lib/wsTransport', async () => {
  const actual = await vi.importActual<typeof import('../lib/wsTransport')>('../lib/wsTransport');
  return {
    ...actual,
    ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  };
});

// Mock xterm.js — it performs real DOM/media-query operations that break in jsdom.
// Use plain classes (no vi.fn() methods) so vi.clearAllMocks() doesn't clear them.
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    static instances: Array<InstanceType<any>> = [];
    options: Record<string, unknown> = {};
    rows = 24;
    cols = 80;
    loadAddon = vi.fn();
    textarea = document.createElement('textarea');
    open = vi.fn((host: HTMLElement) => { host.appendChild(this.textarea); });
    blur = vi.fn(() => this.textarea.blur());
    writeln = vi.fn();
    write = vi.fn((data?: string, cb?: () => void) => cb?.());
    clear = vi.fn();
    dispose = vi.fn();
    resize = vi.fn((cols: number, rows: number) => {
      this.cols = cols;
      this.rows = rows;
    });
    reset = vi.fn();
    scrollToBottom = vi.fn();
    buffer = { active: { viewportY: 0, length: 0 } };
    modes = { mouseTrackingMode: 'none' };
    constructor(options?: Record<string, unknown>) {
      this.options = { ...options };
      (this.constructor as typeof this.constructor & { instances: unknown[] }).instances.push(this);
    }
    wheelHandler: ((event: WheelEvent) => boolean) | null = null;
    keyEventHandler: ((event: KeyboardEvent) => boolean) | null = null;
    onData(): { dispose(): void } { return { dispose() {} }; }
    selectionHandler: (() => void) | null = null;
    onSelectionChange(handler: () => void): { dispose(): void } { this.selectionHandler = handler; return { dispose() {} }; }
    onResize(): { dispose(): void } { return { dispose() {} }; }
    attachCustomWheelEventHandler = vi.fn((handler: (event: WheelEvent) => boolean) => {
      this.wheelHandler = handler;
    });
    attachCustomKeyEventHandler = vi.fn((handler: (event: KeyboardEvent) => boolean) => {
      this.keyEventHandler = handler;
    });
    selection = '';
    getSelection(): string { return this.selection; }
    hasSelection(): boolean { return this.selection.length > 0; }
    focus = vi.fn();
    paste = vi.fn();
  },
}));

// Mock sonner so the paste-failure toast (PAN-2529) is observable in tests.
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    static instances: Array<InstanceType<any>> = [];
    fit = vi.fn();
    proposeDimensions = vi.fn(() => ({ cols: 100, rows: 30 }));
    dispose = vi.fn();
    constructor() {
      (this.constructor as typeof this.constructor & { instances: unknown[] }).instances.push(this);
    }
  },
}));

vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

// Mock WebSocket — XTerminal uses raw WebSocket to /ws/terminal
class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 1;
  binaryType = 'blob';
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  url: string;
  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    // Simulate async open
    setTimeout(() => this.onopen?.(), 0);
  }
}
Object.defineProperty(globalThis, 'WebSocket', {
  value: MockWebSocket,
  writable: true,
  configurable: true,
});

// Mock localStorage
const localStorageMock: Storage = {
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clear: vi.fn(),
  length: 0,
  key: vi.fn(),
};
Object.defineProperty(window, 'localStorage', {
  value: localStorageMock,
  writable: true,
});

// Mock ResizeObserver
class ResizeObserverMock implements ResizeObserver {
  observe = vi.fn();
  disconnect = vi.fn();
  unobserve = vi.fn();
}
global.ResizeObserver = ResizeObserverMock;

// Mock matchMedia for xterm.js
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(), // deprecated
    removeListener: vi.fn(), // deprecated
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

describe('XTerminal', () => {
  let originalClientWidth: PropertyDescriptor | undefined;
  let originalClientHeight: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    MockWebSocket.instances = [];
    (Terminal as unknown as { instances: unknown[] }).instances = [];
    (FitAddon as unknown as { instances: unknown[] }).instances = [];

    // Store original values before modifying
    originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

    // Set up container dimensions for tests
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();

    // Restore original values
    if (originalClientWidth) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
    }
    if (originalClientHeight) {
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
    }
  });

  it('renders terminal container with settings button', async () => {
    render(<XTerminal sessionName="test-session" />);

    // Check that the component renders with settings button
    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });
  });

  it('offers its text to a screen reader without the screen reader mode of xterm (PAN-8432)', async () => {
    render(<XTerminal sessionName="test-session" />);
    const { instances } = Terminal as unknown as {
      instances: Array<{ options: Record<string, unknown>; open: ReturnType<typeof vi.fn>; loadAddon: ReturnType<typeof vi.fn> }>;
    };
    await waitFor(() => expect(instances).toHaveLength(1));
    const { options, open, loadAddon } = instances[0]!;
    expect(options).not.toHaveProperty('screenReaderMode');
    const loaded = loadAddon.mock.calls.findIndex(([addon]) => addon instanceof TerminalTextAddon);
    expect(loadAddon.mock.calls.filter(([addon]) => addon instanceof TerminalTextAddon)).toHaveLength(1);
    expect(open.mock.invocationCallOrder[0]).toBeLessThan(loadAddon.mock.invocationCallOrder[loaded]!);
  });

  it('keeps padding off the measured terminal host (PAN-2619)', async () => {
    const { container } = render(<XTerminal sessionName="test-session" />);
    const frame = container.firstElementChild;
    const terminalHost = container.querySelector('.xterm-host') as HTMLDivElement;
    const terminalMock = Terminal as unknown as {
      instances: Array<{ open: ReturnType<typeof vi.fn> }>;
    };

    await waitFor(() => {
      expect(terminalMock.instances).toHaveLength(1);
    });
    const term = terminalMock.instances[0];

    expect(frame).toHaveClass('min-w-0', 'min-h-0', 'overflow-hidden');
    expect(terminalHost).toHaveClass('xterm-host', 'absolute', 'inset-0');
    expect(term.open).toHaveBeenCalledWith(terminalHost);
    // FitAddon subtracts padding from the generated .xterm element, not this measured host.
    expect(terminalHost.style.padding).toBe('');
  });

  it('says how to leave the terminal, and Shift+Escape leaves it (PAN-8431)', async () => {
    const { container } = render(<XTerminal sessionName="test-session" />);
    const terminalMock = Terminal as unknown as {
      instances: Array<{ textarea: HTMLTextAreaElement; keyEventHandler: ((event: KeyboardEvent) => boolean) | null }>;
    };
    await waitFor(() => expect(terminalMock.instances[0]?.keyEventHandler).toBeTruthy());
    const term = terminalMock.instances[0];
    const host = container.querySelector('.xterm-host') as HTMLDivElement;
    const hint = screen.getByTestId('terminal-exit-hint');

    expect(term.textarea).toHaveAttribute('aria-description', 'Press Shift+Escape to leave the terminal.');
    expect(hint).toHaveTextContent('Shift+Esc leaves the terminal');
    // CSS shows the words while the host has the focus: peer on the host, peer-focus-within on the words.
    expect(host).toHaveClass('peer');
    expect(hint).toHaveClass('hidden', 'peer-focus-within:block', 'pointer-events-none');
    expect(host.tabIndex).toBe(-1);

    term.textarea.focus();
    expect(host).toContainElement(document.activeElement as HTMLElement);
    expect(term.keyEventHandler!(new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true }))).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it('loads auto-copy setting from localStorage', async () => {
    vi.mocked(localStorageMock.getItem).mockReturnValue('false');

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });
  });

  it('uses default auto-copy value when localStorage is empty', async () => {
    vi.mocked(localStorageMock.getItem).mockReturnValue(null);

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });
  });

  it('shows settings panel when settings button is clicked', async () => {
    const user = userEvent.setup();

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });

    const settingsButton = screen.getByTitle('Terminal settings');
    await user.click(settingsButton);

    expect(screen.getByText('Terminal Settings')).toBeInTheDocument();
    expect(screen.getByLabelText('Auto-copy on selection')).toBeInTheDocument();
  });

  it('saves auto-copy setting to localStorage when toggled', async () => {
    const user = userEvent.setup();

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });

    // Open settings panel
    const settingsButton = screen.getByTitle('Terminal settings');
    await user.click(settingsButton);

    // Find and toggle the checkbox
    const checkbox = screen.getByLabelText('Auto-copy on selection');
    await user.click(checkbox);

    expect(localStorageMock.setItem).toHaveBeenCalledWith(
      'overdeck.terminal.autoCopyOnSelect',
      expect.any(String)
    );
  });

  it('toggles auto-copy setting', async () => {
    const user = userEvent.setup();

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });

    // Open settings
    const settingsButton = screen.getByTitle('Terminal settings');
    await user.click(settingsButton);

    const checkbox = screen.getByLabelText('Auto-copy on selection') as HTMLInputElement;
    const initialChecked = checkbox.checked;

    await user.click(checkbox);

    expect(checkbox.checked).toBe(!initialChecked);
    expect(localStorageMock.setItem).toHaveBeenCalled();
  });

  it('respects autoCopyOnSelect prop over localStorage', async () => {
    vi.mocked(localStorageMock.getItem).mockReturnValue('false');

    render(<XTerminal sessionName="test-session" autoCopyOnSelect={true} />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });

    // Should use prop value (true) instead of reading the auto-copy key.
    // (Unrelated localStorage reads — e.g. the optional profiling flag — are fine.)
    expect(localStorageMock.getItem).not.toHaveBeenCalledWith('overdeck.terminal.autoCopyOnSelect');
  });

  it('opens a linked conversation terminal on its /ws/linked path (PAN-4650)', async () => {
    render(<XTerminal sessionName="conv-x" wsPath="/ws/linked/env-desk/terminal" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(new URL(MockWebSocket.instances[0].url).pathname).toBe('/ws/linked/env-desk/terminal');
      expect(new URL(MockWebSocket.instances[0].url).searchParams.get('session')).toBe('conv-x');
    });
  });

  it('sends attach with measured dimensions on connect', async () => {
    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(MockWebSocket.instances[0].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'attach', cols: 100, rows: 30 })
      );
    });
  });

  it('applies snapshot before sending ready', async () => {
    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const ws = MockWebSocket.instances[0];
    const term = (Terminal as unknown as { instances: Array<{ reset: ReturnType<typeof vi.fn>; resize: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> }> }).instances[0];

    ws.onmessage?.({
      data: `\u0000${JSON.stringify({ type: 'snapshot', cols: 120, rows: 32, data: 'hello snapshot' })}`,
    });

    await waitFor(() => {
      expect(term.reset).toHaveBeenCalled();
      expect(term.resize).toHaveBeenCalledWith(120, 32);
      expect(term.write).toHaveBeenCalledWith('hello snapshot', expect.any(Function));
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'ready' }));
    });
  });

  it('applies authoritative size updates from the server', async () => {
    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const ws = MockWebSocket.instances[0];
    const term = (Terminal as unknown as { instances: Array<{ resize: ReturnType<typeof vi.fn> }> }).instances[0];

    ws.onmessage?.({
      data: `\u0000${JSON.stringify({ type: 'size', cols: 90, rows: 28 })}`,
    });

    await waitFor(() => {
      expect(term.resize).toHaveBeenCalledWith(90, 28);
    });
  });

  it('opts in to the terminal heartbeat', async () => {
    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(MockWebSocket.instances[0].url).toContain('heartbeat=1');
    });
  });

  it('answers a ping frame with a pong', async () => {
    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const ws = MockWebSocket.instances[0];
    const term = (Terminal as unknown as { instances: Array<{ write: ReturnType<typeof vi.fn> }> }).instances[0];

    ws.onmessage?.({ data: `\u0000${JSON.stringify({ type: 'ping' })}` });

    await waitFor(() => {
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'pong' }));
    });
    expect(ws.send.mock.calls.filter(([msg]) => msg === JSON.stringify({ type: 'pong' }))).toHaveLength(1);
    expect(term.write.mock.calls.some(([data]) => typeof data === 'string' && data.includes('ping'))).toBe(false);
  });

  it('decodes a UTF-8 character split across two binary frames (PAN-6445)', async () => {
    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const ws = MockWebSocket.instances[0];
    const term = (Terminal as unknown as { instances: Array<{ write: ReturnType<typeof vi.fn> }> }).instances[0];

    ws.onmessage?.({ data: new Uint8Array([0xf0, 0x9f]).buffer });
    ws.onmessage?.({ data: new Uint8Array([0x9a, 0x80]).buffer });

    const written = term.write.mock.calls.map(([data]) => (typeof data === 'string' ? data : '')).join('');
    expect(written).toContain('\u{1F680}');
    expect(written).not.toContain('\uFFFD');
  });

  it('drops unknown control frames', async () => {
    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const ws = MockWebSocket.instances[0];
    const term = (Terminal as unknown as { instances: Array<{ write: ReturnType<typeof vi.fn> }> }).instances[0];

    ws.onmessage?.({ data: `\u0000${JSON.stringify({ type: 'future' })}` });

    expect(term.write.mock.calls.some(([data]) => typeof data === 'string' && data.includes('future'))).toBe(false);
  });

  it('never fits or sends a resize while the host is hidden', async () => {
    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    const ws = MockWebSocket.instances[0];
    const fit = (FitAddon as unknown as {
      instances: Array<{ fit: ReturnType<typeof vi.fn>; proposeDimensions: ReturnType<typeof vi.fn> }>;
    }).instances[0];
    // Snapshot at the size the fit addon proposes, so going live sends no resize.
    ws.onmessage?.({
      data: `\u0000${JSON.stringify({ type: 'snapshot', cols: 100, rows: 30, data: '' })}`,
    });
    const resizes = () => ws.send.mock.calls.filter(([msg]) => JSON.parse(String(msg)).type === 'resize');
    expect(resizes()).toHaveLength(0);

    vi.useFakeTimers();
    try {
      // Hidden by the backend-outage boundary: no layout box. A percent-sized
      // host would still let the fit addon propose a tiny grid.
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 0 });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 0 });
      fit.proposeDimensions.mockReturnValue({ cols: 9, rows: 5 });
      fit.fit.mockClear();
      window.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(300);
      expect(fit.fit).not.toHaveBeenCalled();
      expect(resizes()).toHaveLength(0);

      // Shown again at a real size: the resize goes through.
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 800 });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });
      fit.proposeDimensions.mockReturnValue({ cols: 110, rows: 32 });
      window.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(300);
      expect(resizes()).toEqual([[JSON.stringify({ type: 'resize', cols: 110, rows: 32 })]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the Overdeck context menu on right-click', async () => {
    const { container } = render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const terminalSurface = container.querySelector('.xterm-host') as HTMLDivElement | null;
    expect(terminalSurface).toBeTruthy();

    fireEvent.contextMenu(terminalSurface!, { clientX: 32, clientY: 64 });

    expect(await screen.findByText('Paste')).toBeInTheDocument();
  });

  it('preserves a selection on right-click and offers Copy', async () => {
    const { container } = render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const term = (Terminal as unknown as { instances: Array<{ selection: string }> }).instances[0];
    term.selection = 'selected output';
    const terminalSurface = container.querySelector('.xterm-host') as HTMLDivElement;
    const rightMouseDown = new MouseEvent('mousedown', { button: 2, bubbles: true, cancelable: true });
    const stopPropagation = vi.spyOn(rightMouseDown, 'stopPropagation');

    terminalSurface.dispatchEvent(rightMouseDown);
    fireEvent.contextMenu(terminalSurface, { clientX: 32, clientY: 64 });

    expect(stopPropagation).toHaveBeenCalled();
    expect(await screen.findByText('Copy')).toBeInTheDocument();
    expect(screen.getByText('Paste')).toBeInTheDocument();
  });

  it('surfaces a visible toast when context-menu paste cannot read the clipboard (PAN-2529)', async () => {
    const { toast } = await import('sonner');
    const readTextMock = vi.fn().mockRejectedValue(
      new DOMException('Document is not focused', 'NotAllowedError'),
    );
    Object.defineProperty(navigator, 'clipboard', {
      value: { readText: readTextMock, writeText: vi.fn() },
      writable: true,
      configurable: true,
    });

    const { container } = render(<XTerminal sessionName="test-session" />);
    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const terminalSurface = container.querySelector('.xterm-host') as HTMLDivElement | null;
    fireEvent.contextMenu(terminalSurface!, { clientX: 32, clientY: 64 });
    fireEvent.click(await screen.findByText('Paste'));

    await waitFor(() => {
      expect(readTextMock).toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Ctrl+V'));
    });
  });

  it('routes context-menu paste through xterm.paste instead of the raw WebSocket (PAN-4557)', async () => {
    const readTextMock = vi.fn().mockResolvedValue('line1\nline2');
    Object.defineProperty(navigator, 'clipboard', {
      value: { readText: readTextMock, writeText: vi.fn() },
      writable: true,
      configurable: true,
    });

    const { container } = render(<XTerminal sessionName="test-session" />);
    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    const ws = MockWebSocket.instances[0];

    const terminalSurface = container.querySelector('.xterm-host') as HTMLDivElement | null;
    fireEvent.contextMenu(terminalSurface!, { clientX: 32, clientY: 64 });
    fireEvent.click(await screen.findByText('Paste'));

    const term = (Terminal as unknown as { instances: Array<{ paste: ReturnType<typeof vi.fn> }> }).instances[0];
    await waitFor(() => {
      expect(term.paste).toHaveBeenCalledWith('line1\nline2');
    });
    expect(ws.send.mock.calls.some(([data]) => data === 'line1\nline2')).toBe(false);
  });

  it('contains wheel events inside the terminal surface', async () => {
    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const term = (Terminal as unknown as { instances: Array<{ wheelHandler: ((event: WheelEvent) => boolean) | null }> }).instances[0];
    expect(term.wheelHandler).toBeTruthy();

    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    const event = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
    Object.defineProperty(event, 'preventDefault', { value: preventDefault });
    Object.defineProperty(event, 'stopPropagation', { value: stopPropagation });

    const result = term.wheelHandler!(event);

    expect(result).toBe(true);
    expect(preventDefault).toHaveBeenCalled();
    expect(stopPropagation).toHaveBeenCalled();
  });

  it('lets plain Ctrl+V fall through to the native browser paste on non-Mac', async () => {
    // Earlier tests stub getItem with a persistent return value; pin the
    // "nothing stored" default explicitly.
    vi.mocked(localStorageMock.getItem).mockReturnValue(null);

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const term = (Terminal as unknown as { instances: Array<{ keyEventHandler: ((event: KeyboardEvent) => boolean) | null }> }).instances[0];
    expect(term.keyEventHandler).toBeTruthy();

    // Plain Ctrl+V keydown: xterm must skip it (return false) so the browser's
    // trusted `paste` event reaches xterm's helper textarea.
    const ctrlV = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true });
    expect(term.keyEventHandler!(ctrlV)).toBe(false);

    // Ctrl+Shift+V and other keys keep xterm's default handling.
    const ctrlShiftV = new KeyboardEvent('keydown', { key: 'V', ctrlKey: true, shiftKey: true });
    expect(term.keyEventHandler!(ctrlShiftV)).toBe(true);
    const plainV = new KeyboardEvent('keydown', { key: 'v' });
    expect(term.keyEventHandler!(plainV)).toBe(true);
    const ctrlC = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true });
    expect(term.keyEventHandler!(ctrlC)).toBe(true);
    // keyup for the same combo must not be swallowed either.
    const ctrlVUp = new KeyboardEvent('keyup', { key: 'v', ctrlKey: true });
    expect(term.keyEventHandler!(ctrlVUp)).toBe(true);
  });

  it('copies an active selection on Ctrl+C instead of sending an interrupt', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { readText: vi.fn(), writeText },
      writable: true,
      configurable: true,
    });

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const term = (Terminal as unknown as {
      instances: Array<{ selection: string; keyEventHandler: ((event: KeyboardEvent) => boolean) | null }>;
    }).instances[0];
    term.selection = 'selected output';
    const ctrlC = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });

    expect(term.keyEventHandler!(ctrlC)).toBe(false);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('selected output'));
    expect(ctrlC.defaultPrevented).toBe(true);
  });

  it('sends Ctrl+V to the terminal when the Ctrl+V-pastes setting is off', async () => {
    // Stored 'false' → vim-friendly mode: xterm keeps its default handling
    // (literal ^V to the pty) and paste falls back to Ctrl+Shift+V.
    vi.mocked(localStorageMock.getItem).mockReturnValue('false');

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const term = (Terminal as unknown as { instances: Array<{ keyEventHandler: ((event: KeyboardEvent) => boolean) | null }> }).instances[0];
    expect(term.keyEventHandler).toBeTruthy();

    const ctrlV = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true });
    expect(term.keyEventHandler!(ctrlV)).toBe(true);
  });

  it('toggling the Ctrl+V-pastes setting takes effect without recreating the terminal', async () => {
    const user = userEvent.setup();
    vi.mocked(localStorageMock.getItem).mockReturnValue(null);

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const term = (Terminal as unknown as { instances: Array<{ keyEventHandler: ((event: KeyboardEvent) => boolean) | null }> }).instances[0];
    const ctrlV = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true });
    expect(term.keyEventHandler!(ctrlV)).toBe(false);

    await user.click(screen.getByTitle('Terminal settings'));
    await user.click(screen.getByLabelText('Ctrl+V pastes clipboard'));

    expect(localStorageMock.setItem).toHaveBeenCalledWith(
      'overdeck.terminal.ctrlVPaste',
      'false'
    );
    // Same handler instance (terminal not recreated) now lets Ctrl+V through.
    expect(term.keyEventHandler!(ctrlV)).toBe(true);
  });
});

describe('XTerminal - Auto-copy toggle (PAN-6445)', () => {
  let originalClientWidth: PropertyDescriptor | undefined;
  let originalClientHeight: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    MockWebSocket.instances = [];
    (Terminal as unknown as { instances: unknown[] }).instances = [];
    vi.mocked(localStorageMock.getItem).mockReturnValue(null);
    originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
    if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
  });

  async function openAndToggleAutoCopy() {
    render(<XTerminal sessionName="test-session" />);
    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    fireEvent.click(screen.getByTitle('Terminal settings'));
    const checkbox = screen.getByLabelText('Auto-copy on selection') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);
  }

  it('keeps the same WebSocket and terminal when Auto-copy is toggled', async () => {
    await openAndToggleAutoCopy();
    const term = (Terminal as unknown as { instances: Array<{ dispose: ReturnType<typeof vi.fn> }> }).instances[0]!;

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(term.dispose).not.toHaveBeenCalled();
    expect((Terminal as unknown as { instances: unknown[] }).instances).toHaveLength(1);
  });

  it('drops a pending copy when Auto-copy is turned off before its timer runs', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText, readText: vi.fn() }, configurable: true });
    render(<XTerminal sessionName="test-session" />);
    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    const term = (Terminal as unknown as { instances: Array<{ selection: string; selectionHandler: (() => void) | null }> }).instances[0]!;

    vi.useFakeTimers();
    term.selection = 'first selection';
    term.selectionHandler?.();
    fireEvent.click(screen.getByTitle('Terminal settings'));
    fireEvent.click(screen.getByLabelText('Auto-copy on selection'));
    term.selection = 'second selection';
    await vi.advanceTimersByTimeAsync(1_000);

    expect(writeText).not.toHaveBeenCalled();
  });

  it('does not copy a selection once Auto-copy is turned off after connect', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText, readText: vi.fn() }, configurable: true });
    await openAndToggleAutoCopy();
    const term = (Terminal as unknown as { instances: Array<{ selection: string; selectionHandler: (() => void) | null }> }).instances[0]!;

    vi.useFakeTimers();
    term.selection = 'selected text';
    term.selectionHandler?.();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(writeText).not.toHaveBeenCalled();
  });
});

describe('XTerminal - Platform Detection', () => {
  const originalPlatform = navigator.platform;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'platform', {
      value: originalPlatform,
      writable: true,
      configurable: true,
    });
  });

  it('detects Mac platform', async () => {
    Object.defineProperty(navigator, 'platform', {
      value: 'MacIntel',
      writable: true,
      configurable: true,
    });

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });
  });

  it('detects Windows platform', async () => {
    Object.defineProperty(navigator, 'platform', {
      value: 'Win32',
      writable: true,
      configurable: true,
    });

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });
  });

  it('detects Linux platform', async () => {
    Object.defineProperty(navigator, 'platform', {
      value: 'Linux x86_64',
      writable: true,
      configurable: true,
    });

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });
  });
});

describe('XTerminal - WebSocket', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
  });

  it('component renders with WebSocket support', async () => {
    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });
  });
});

describe('XTerminal - session mint (PAN-1166 W8)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(ensureDashboardSession).mockResolvedValue(undefined);
    MockWebSocket.instances = [];
    (Terminal as unknown as { instances: unknown[] }).instances = [];
    (FitAddon as unknown as { instances: unknown[] }).instances = [];
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('never opens a socket when the session mint is refused (401)', async () => {
    vi.mocked(ensureDashboardSession).mockRejectedValue(new DashboardSessionUnauthorizedError('http://localhost/api/dashboard/session'));

    render(<XTerminal sessionName="test-session" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(MockWebSocket.instances).toHaveLength(0);

    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  it('opens the terminal socket once the session mint resolves', async () => {
    render(<XTerminal sessionName="test-session" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toContain('/ws/terminal?session=');
    expect(ensureDashboardSession).toHaveBeenCalled();
  });
});

describe('XTerminal - patient reconnect', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    MockWebSocket.instances = [];
    (Terminal as unknown as { instances: unknown[] }).instances = [];
    (FitAddon as unknown as { instances: unknown[] }).instances = [];
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('adds stable per-terminal jitter to reconnect attempts', async () => {
    vi.mocked(Math.random).mockReturnValue(0.5);
    render(<XTerminal sessionName="test-session" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onclose?.({ code: 1006, reason: 'restart' }));
    await act(async () => vi.advanceTimersByTimeAsync(1_249));
    expect(MockWebSocket.instances).toHaveLength(1);

    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('keeps reconnecting past five attempts without writing retry messages to scrollback', async () => {
    render(<XTerminal sessionName="test-session" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    const term = (Terminal as unknown as {
      instances: Array<{ writeln: ReturnType<typeof vi.fn> }>;
    }).instances[0];
    const delays = [1_000, 2_000, 4_000, 5_000, 5_000, 5_000, 5_000, 5_000];
    for (const delay of delays) {
      const socket = MockWebSocket.instances.at(-1)!;
      act(() => socket.onclose?.({ code: 1006, reason: 'restart' }));
      expect(screen.getByRole('status')).toHaveTextContent('Connection lost — reconnecting…');
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }

    expect(MockWebSocket.instances).toHaveLength(9);
    expect(term.writeln).not.toHaveBeenCalled();
  });

  it('treats close code 4503 as a planned restart and clears the banner after recovery', async () => {
    render(<XTerminal sessionName="test-session" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onclose?.({ code: 4503, reason: 'server-restarting' }));

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Dashboard restarting — reconnecting automatically…');
    expect(status).toHaveClass('text-muted-foreground');
    expect(status).not.toHaveTextContent('Connection lost');

    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(MockWebSocket.instances).toHaveLength(2);

    act(() => {
      MockWebSocket.instances[1].onmessage?.({
        data: `\u0000${JSON.stringify({ type: 'snapshot', data: 'healthy', cols: 80, rows: 24 })}`,
      });
    });

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows a manual Reconnect button when the five-minute window expires', async () => {
    const onDisconnect = vi.fn();
    render(<XTerminal sessionName="test-session" onDisconnect={onDisconnect} />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onclose?.({ code: 1006, reason: 'restart' }));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(MockWebSocket.instances).toHaveLength(2);

    await act(async () => vi.advanceTimersByTimeAsync(PATIENT_WINDOW_MS - 1_000));
    act(() => MockWebSocket.instances[1].onclose?.({ code: 1006, reason: 'still down' }));

    expect(MockWebSocket.instances).toHaveLength(2);
    expect(screen.getByRole('status')).toHaveTextContent('Connection unavailable.');
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    expect(onDisconnect).not.toHaveBeenCalled();
  });

  it('reconnects immediately when requested and clears the overlay on snapshot data', async () => {
    render(<XTerminal sessionName="test-session" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onclose?.({ code: 1006, reason: 'restart' }));
    await act(async () => vi.advanceTimersByTimeAsync(PATIENT_WINDOW_MS));
    act(() => MockWebSocket.instances[1].onclose?.({ code: 1006, reason: 'still down' }));

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    // connect() awaits the session mint before opening the socket (PAN-1166 W8).
    await act(async () => vi.advanceTimersByTimeAsync(0));

    expect(MockWebSocket.instances).toHaveLength(3);
    expect(screen.getByRole('status')).toHaveTextContent('Connection lost — reconnecting…');

    const snapshot = '\u001b[31mreconnected snapshot\u001b[0m';
    act(() => {
      MockWebSocket.instances[2].onmessage?.({
        data: `\u0000${JSON.stringify({ type: 'snapshot', data: snapshot, cols: 80, rows: 24 })}`,
      });
    });

    const term = (Terminal as unknown as {
      instances: Array<{ write: ReturnType<typeof vi.fn> }>;
    }).instances[0];
    expect(term.write).toHaveBeenCalledWith(snapshot, expect.any(Function));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('starts a fresh reconnect window after a snapshot proves the connection healthy', async () => {
    render(<XTerminal sessionName="test-session" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onclose?.({ code: 1006, reason: 'restart' }));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => vi.advanceTimersByTimeAsync(PATIENT_WINDOW_MS));

    const reconnected = MockWebSocket.instances[1];
    act(() => reconnected.onmessage?.({
      data: `\u0000${JSON.stringify({ type: 'snapshot', cols: 100, rows: 30, data: 'healthy' })}`,
    }));
    act(() => reconnected.onclose?.({ code: 1006, reason: 'another restart' }));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));

    expect(MockWebSocket.instances).toHaveLength(3);
  });

  it('closes the replacement socket on unmount without scheduling another retry', async () => {
    const { unmount } = render(<XTerminal sessionName="test-session" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onclose?.({ code: 1006, reason: 'restart' }));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));

    const replacement = MockWebSocket.instances[1];
    const queuedCloseHandler = replacement.onclose;
    unmount();

    expect(replacement.close).toHaveBeenCalledOnce();
    expect(replacement.onclose).toBeNull();

    act(() => queuedCloseHandler?.({ code: 1006, reason: 'queued-after-unmount' }));
    await act(async () => vi.runOnlyPendingTimersAsync());

    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('retries a 4404 once, then treats a second 4404 as fatal (PAN-3921)', async () => {
    const onDisconnect = vi.fn();
    render(<XTerminal sessionName="test-session" onDisconnect={onDisconnect} />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onmessage?.({ data: `\u0000${JSON.stringify({ type: 'snapshot', cols: 80, rows: 24, data: 'hello' })}` }));
    act(() => MockWebSocket.instances[0].onclose?.({ code: 4404, reason: 'missing' }));
    await act(async () => vi.advanceTimersByTimeAsync(3_000));

    // The first 4404 may be a respawn gap: one reconnect, no "has ended" yet.
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(onDisconnect).not.toHaveBeenCalled();

    act(() => MockWebSocket.instances[1].onclose?.({ code: 4404, reason: 'missing' }));
    await act(async () => vi.runOnlyPendingTimersAsync());

    const term = (Terminal as unknown as {
      instances: Array<{ writeln: ReturnType<typeof vi.fn> }>;
    }).instances[0];
    expect(term.writeln).toHaveBeenCalledWith(expect.stringContaining('has ended'));
    expect(onDisconnect).toHaveBeenCalledOnce();
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('stops saying "reconnecting" once the session is gone, and can reconnect by hand (PAN-7053)', async () => {
    render(<XTerminal sessionName="test-session" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onmessage?.({ data: `\u0000${JSON.stringify({ type: 'snapshot', cols: 80, rows: 24, data: 'hello' })}` }));
    act(() => MockWebSocket.instances[0].onclose?.({ code: 4404, reason: 'missing' }));
    expect(screen.getByRole('status')).toHaveTextContent('Checking whether this session is still running');
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    act(() => MockWebSocket.instances[1].onclose?.({ code: 4404, reason: 'missing' }));

    expect(screen.getByRole('status')).toHaveTextContent('This session has ended.');
    expect(screen.getByRole('status')).not.toHaveTextContent('reconnecting');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(MockWebSocket.instances).toHaveLength(3);

    // A manual attempt gets its own one retry.
    act(() => MockWebSocket.instances[2].onclose?.({ code: 4404, reason: 'missing' }));
    expect(screen.getByRole('status')).toHaveTextContent('Checking whether');
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(MockWebSocket.instances).toHaveLength(4);
  });

  it('PAN-7454: never says "Connection lost" after a 4404', async () => {
    const onDisconnect = vi.fn();
    render(<XTerminal sessionName="agent-pan-1-nobody" onDisconnect={onDisconnect} wayOut={<button type="button">Open conversation</button>} />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onclose?.({ code: 4404, reason: 'session-not-found' }));
    expect(screen.getByRole('status')).toHaveTextContent('Checking whether this session is still running…');
    expect(screen.queryByRole('button', { name: 'Open conversation' })).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    act(() => MockWebSocket.instances[1].onclose?.({ code: 4404, reason: 'session-not-found' }));

    expect(screen.getByRole('status')).toHaveTextContent('There is no terminal for this session.');
    expect(screen.getByRole('button', { name: 'Open conversation' })).toBeInTheDocument();
    expect(onDisconnect).toHaveBeenCalledOnce();
    const term = (Terminal as unknown as { instances: Array<{ writeln: ReturnType<typeof vi.fn> }> }).instances[0];
    expect(term.writeln).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(MockWebSocket.instances).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByRole('status')).not.toHaveTextContent('Connection lost');
  });

  it('PAN-7454: an old handle stops at once and says the terminal is gone', async () => {
    render(<XTerminal sessionName="term_66390d8e1e6bbb2" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onclose?.({ code: 4404, reason: 'stale-terminal-handle' }));
    expect(screen.getByRole('status')).toHaveTextContent("This tab's terminal is gone. Open the agent from its issue.");
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('PAN-7454: another session gets its own retry and no message of the last one', async () => {
    const { rerender } = render(<XTerminal sessionName="agent-pan-1" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    act(() => MockWebSocket.instances[0].onmessage?.({ data: `\u0000${JSON.stringify({ type: 'snapshot', cols: 80, rows: 24, data: 'hello' })}` }));
    act(() => MockWebSocket.instances[0].onclose?.({ code: 4404, reason: 'session-not-found' }));
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    act(() => MockWebSocket.instances[1].onclose?.({ code: 4404, reason: 'session-not-found' }));
    expect(screen.getByRole('status')).toHaveTextContent('This session has ended.');

    rerender(<XTerminal sessionName="agent-pan-2" />);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByRole('status')).toBeNull();
    act(() => MockWebSocket.instances[2].onclose?.({ code: 4404, reason: 'session-not-found' }));
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    act(() => MockWebSocket.instances[3].onclose?.({ code: 4404, reason: 'session-not-found' }));
    expect(screen.getByRole('status')).toHaveTextContent('There is no terminal for this session.');
  });

  it('PAN-7454: a kept terminal reconnects by itself when its ended agent runs again', async () => {
    function Host({ live }: { live: boolean }) {
      const kept = useKeptTerminal('agent-pan-1', true, live ? 'agent-pan-1' : null);
      return kept && <XTerminal key={kept.run} sessionName={kept.name} />;
    }
    const { rerender } = render(<Host live />);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    act(() => MockWebSocket.instances[0].onmessage?.({ data: `\u0000${JSON.stringify({ type: 'snapshot', cols: 80, rows: 24, data: 'hello' })}` }));
    act(() => MockWebSocket.instances[0].onclose?.({ code: 4404, reason: 'session-not-found' }));
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    act(() => MockWebSocket.instances[1].onclose?.({ code: 4404, reason: 'session-not-found' }));
    rerender(<Host live={false} />);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByRole('status')).toHaveTextContent('This session has ended.');
    expect(MockWebSocket.instances).toHaveLength(2);

    rerender(<Host live />);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(MockWebSocket.instances).toHaveLength(3);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('PAN-8546: shows why a terminal was refused, stops trying and tells no host of a disconnect', async () => {
    const onDisconnect = vi.fn();
    render(<XTerminal sessionName="conv-x" wsPath="/ws/linked/env-desk/terminal" onDisconnect={onDisconnect} />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onclose?.({ code: 4403, reason: 'Forbidden: this machine or app belongs to somebody else' }));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));

    expect(screen.getByRole('status')).toHaveTextContent('The machine refused this terminal: Forbidden: this machine or app belongs to somebody else');
    expect(screen.getByRole('status')).not.toHaveTextContent('reconnecting');
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(onDisconnect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('names Herdr and keeps retrying while the terminal backend is down (PAN-7053)', async () => {
    const onDisconnect = vi.fn();
    render(<XTerminal sessionName="test-session" onDisconnect={onDisconnect} />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onclose?.({ code: 4504, reason: 'terminal-backend-down' }));

    expect(screen.getByRole('status')).toHaveTextContent('Herdr, the terminal backend, is not answering');
    expect(onDisconnect).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('a heartbeat ping does not reset the one-shot 4404 retry latch (PAN-4434)', async () => {
    const onDisconnect = vi.fn();
    render(<XTerminal sessionName="test-session" onDisconnect={onDisconnect} />);
    await act(async () => vi.advanceTimersByTimeAsync(0));

    act(() => MockWebSocket.instances[0].onmessage?.({ data: `\u0000${JSON.stringify({ type: 'snapshot', cols: 80, rows: 24, data: 'hello' })}` }));
    act(() => MockWebSocket.instances[0].onclose?.({ code: 4404, reason: 'missing' }));
    await act(async () => vi.advanceTimersByTimeAsync(3_000));

    expect(MockWebSocket.instances).toHaveLength(2);

    // A ping arrives during the reconnect's respawn wait — it must not look like
    // real session traffic and reset the retry latch.
    act(() => MockWebSocket.instances[1].onmessage?.({ data: `\u0000${JSON.stringify({ type: 'ping' })}` }));

    act(() => MockWebSocket.instances[1].onclose?.({ code: 4404, reason: 'missing' }));
    await act(async () => vi.runOnlyPendingTimersAsync());

    const term = (Terminal as unknown as {
      instances: Array<{ writeln: ReturnType<typeof vi.fn> }>;
    }).instances[0];
    expect(term.writeln).toHaveBeenCalledWith(expect.stringContaining('has ended'));
    expect(onDisconnect).toHaveBeenCalledOnce();
    expect(MockWebSocket.instances).toHaveLength(2);
  });
});

describe('XTerminal - Clipboard Functionality', () => {
  let originalClientWidth: PropertyDescriptor | undefined;
  let originalClientHeight: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.clearAllMocks();

    // Store original values before modifying
    originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

    // Set up container dimensions for tests
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();

    // Restore original values
    if (originalClientWidth) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
    }
    if (originalClientHeight) {
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
    }
  });

  it('mocks navigator.clipboard for paste operations', async () => {
    // Mock navigator.clipboard
    const readTextMock = vi.fn().mockResolvedValue('pasted text');
    Object.defineProperty(global, 'navigator', {
      value: {
        clipboard: {
          writeText: vi.fn().mockResolvedValue(undefined),
          readText: readTextMock,
        },
      },
      writable: true,
      configurable: true,
    });

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });

    // Verify clipboard mock is set up
    expect(navigator.clipboard.readText).toBeDefined();
    expect(navigator.clipboard.writeText).toBeDefined();
  });

  it('saves auto-copy setting even when localStorage throws', async () => {
    // Mock localStorage to throw on setItem
    vi.mocked(localStorageMock.setItem).mockImplementation(() => {
      throw new Error('localStorage not available');
    });

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();

    render(<XTerminal sessionName="test-session" />);

    await waitFor(() => {
      expect(screen.getByTitle('Terminal settings')).toBeInTheDocument();
    });

    // Open settings
    const settingsButton = screen.getByTitle('Terminal settings');
    await user.click(settingsButton);

    const checkbox = screen.getByLabelText('Auto-copy on selection');
    await user.click(checkbox);

    // Should not throw, error should be caught and logged
    expect(localStorageMock.setItem).toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });
});

describe('XTerminal color theme palette (PAN-4644)', () => {
  const defaultActive = () => ({ light: BUILTIN_COLOR_THEMES['overdeck-light'], dark: BUILTIN_COLOR_THEMES['overdeck-dark'] });

  function theme(overrides: Partial<ColorTheme> & { id: string; type: 'light' | 'dark' }): ColorTheme {
    return { builtin: false, name: overrides.id, ...overrides };
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(ensureDashboardSession).mockResolvedValue(undefined);
    MockWebSocket.instances = [];
    (Terminal as unknown as { instances: unknown[] }).instances = [];
    (FitAddon as unknown as { instances: unknown[] }).instances = [];
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });
    useColorTheme.setState({ active: defaultActive() });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useColorTheme.setState({ active: defaultActive() });
  });

  it('ac1: renders with the dark selection effective palette', async () => {
    vi.mocked(localStorageMock.getItem).mockReturnValue(null);
    useTheme.setState({ theme: 'dark', resolvedTheme: 'dark' });
    useColorTheme.setState({
      active: { ...defaultActive(), dark: theme({ id: 'ayu-dark', type: 'dark', terminal: { background: '#0d1017', red: '#f06b73' } }) },
    });

    render(<XTerminal sessionName="ac1-session" />);

    const terminalMock = Terminal as unknown as { instances: Array<{ options: { theme?: { background?: string; red?: string } } }> };
    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(MockWebSocket.instances[0].send).toHaveBeenCalledWith(JSON.stringify({ type: 'attach', cols: 100, rows: 30 }));
    });
    expect(terminalMock.instances[0].options.theme?.background).toBe('#0d1017');
    expect(terminalMock.instances[0].options.theme?.red).toBe('#f06b73');
  });

  it('ac2: a per-pane light override uses the light slot effective palette', async () => {
    vi.mocked(localStorageMock.getItem).mockImplementation((key: string) => (key.startsWith('overdeck.terminal.theme.') ? 'light' : null));
    useTheme.setState({ theme: 'dark', resolvedTheme: 'dark' });
    useColorTheme.setState({
      active: { ...defaultActive(), light: theme({ id: 'ayu-light', type: 'light', terminal: { background: '#fafafa' } }) },
    });

    render(<XTerminal sessionName="ac2-session" />);

    const terminalMock = Terminal as unknown as { instances: Array<{ options: { theme?: { background?: string } } }> };
    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(MockWebSocket.instances[0].send).toHaveBeenCalledWith(JSON.stringify({ type: 'attach', cols: 100, rows: 30 }));
    });
    expect(terminalMock.instances[0].options.theme?.background).toBe('#fafafa');
  });

  it('ac3: a dark selection change updates a live terminal without remounting', async () => {
    vi.mocked(localStorageMock.getItem).mockReturnValue(null);
    useTheme.setState({ theme: 'dark', resolvedTheme: 'dark' });
    useColorTheme.setState({
      active: { ...defaultActive(), dark: theme({ id: 'first', type: 'dark', terminal: { background: '#111111' } }) },
    });

    render(<XTerminal sessionName="ac3-session" />);

    const terminalMock = Terminal as unknown as { instances: Array<{ options: { theme?: { background?: string } } }> };
    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(MockWebSocket.instances[0].send).toHaveBeenCalledWith(JSON.stringify({ type: 'attach', cols: 100, rows: 30 }));
    });
    expect(terminalMock.instances[0].options.theme?.background).toBe('#111111');

    act(() => {
      useColorTheme.setState((state) => ({
        active: { ...state.active, dark: theme({ id: 'second', type: 'dark', terminal: { background: '#222222' } }) },
      }));
    });

    await waitFor(() => {
      expect(terminalMock.instances[0].options.theme?.background).toBe('#222222');
    });
    expect(terminalMock.instances).toHaveLength(1);
  });

  it('a change to Blueprint recolors a live terminal without remounting (PAN-7134)', async () => {
    vi.mocked(localStorageMock.getItem).mockReturnValue(null);
    useTheme.setState({ theme: 'dark', resolvedTheme: 'dark' });
    useDesignLanguage.setState({ designLanguage: 'broadsheet' });

    render(<XTerminal sessionName="blueprint-session" />);

    const terminalMock = Terminal as unknown as { instances: Array<{ options: { theme?: { background?: string } } }> };
    await waitFor(() => expect(terminalMock.instances[0]?.options.theme?.background).toBe('#1a1a2e'));

    act(() => useDesignLanguage.setState({ designLanguage: 'blueprint' }));

    await waitFor(() => expect(terminalMock.instances[0].options.theme?.background).toBe('#0f1d28'));
    expect(terminalMock.instances).toHaveLength(1);
    act(() => useDesignLanguage.setState({ designLanguage: 'broadsheet' }));
  });
});
