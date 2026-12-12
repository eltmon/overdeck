import { useEffect, useRef, useCallback, useState } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { Sun, Moon, SunMoon } from 'lucide-react';
import { toast } from 'sonner';
import { onTerminalFocusRequest, useTerminalFocusRequest } from '../lib/terminalFocusRequest';
import { useTheme } from '../hooks/useTheme';
import { useDesignLanguage } from '../hooks/useDesignLanguage';
import { useColorTheme } from '../hooks/useColorTheme';
import type { TerminalPalette } from '@overdeck/contracts';
import {
  createReconnectJitter,
  nextReconnectDelay,
  type ReconnectPolicyState,
} from '../lib/terminalReconnectPolicy';
import { ensureDashboardSession } from '../lib/wsTransport';
import { DashboardSessionUnauthorizedError } from '../lib/dashboardSessionError';
import { parseTerminalControlFrame, TERMINAL_CONTROL_PREFIX, TERMINAL_PONG_MESSAGE } from './terminal/terminalControlFrames';
import { attachWebLinks } from '../lib/terminalWebLinks';

// xterm's ITheme keys are named identically to TerminalPalette's (PAN-4644),
// so this is a direct pass-through — the active color theme's effective
// terminal palette (useColorTheme) decides the actual colors.
function xtermTheme(palette: TerminalPalette): ITheme {
  return { ...palette };
}

// xterm renders glyphs into its own canvas (WebGL) or DOM cells it styles
// itself — it needs a concrete font-family string at Terminal construction
// time and cannot consume a CSS custom property directly. Reading the
// resolved --font-mono value here (PAN-3410 NFR-3) keeps this in sync with
// the active Ledger/Broadsheet theme instead of hardcoding one theme's value;
// the literal fallback only applies if the token isn't defined yet.
function resolveMonoFontFamily(): string {
  const fallback = "'SF Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', monospace";
  const resolved = getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim();
  return resolved || fallback;
}

// Debounce utility to prevent resize spam
function debounce<T extends (...args: unknown[]) => void>(fn: T, ms: number): (...args: Parameters<T>) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: Parameters<T>) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

// Optional /ws/terminal cold-path profiling. Enable with
// `localStorage.OVERDECK_TERMINAL_PROFILE = '1'` (then reload) — pairs with
// the server-side OVERDECK_TERMINAL_PROFILE env var.
const TERMINAL_PROFILE_ENABLED = (() => {
  try {
    return localStorage.getItem('OVERDECK_TERMINAL_PROFILE') === '1';
  } catch {
    return false;
  }
})();
function profMark(sessionName: string, t0: number, label: string, extra?: string): void {
  if (!TERMINAL_PROFILE_ENABLED) return;
  const now = performance.now();
  const ms = now - t0;
  const clickT = (window as unknown as { __panTerminalClickAt?: number }).__panTerminalClickAt;
  const sinceClick = clickT ? ` clickΔ=${(now - clickT).toFixed(1)}ms` : '';
  console.log(`[xterm-prof] ${sessionName} +${ms.toFixed(1)}ms t=${now.toFixed(1)}${sinceClick} ${label}${extra ? ' ' + extra : ''}`);
}

interface XTerminalProps {
  sessionName: string;
  token?: string;
  onDisconnect?: () => void;
  autoCopyOnSelect?: boolean;
  /** When embedded in a host that owns its own chrome (e.g. the terminal
   * drawer), hide the built-in settings gear to avoid duplicate controls. */
  embedded?: boolean;
  /** PAN-4650: the terminal WebSocket path; a linked conversation uses `/ws/linked/<env>/terminal`. */
  wsPath?: string;
  /** PAN-6014: take focus on the first snapshot when lib/terminalFocusRequest names this key. */
  focusKey?: string;
}

type ConnectionStatus = 'connected' | 'reconnecting' | 'restarting' | 'failed';

const SERVER_RESTARTING_CLOSE_CODE = 4503;
const SESSION_NOT_FOUND_RETRY_MS = 3_000; // the single retry of a 4404 (PAN-3921)

// Context menu state
interface ContextMenuState {
  visible: boolean;
  x: number;
  y: number;
  canCopy: boolean;
}

// Storage key for auto-copy preference
const AUTOCOPY_STORAGE_KEY = 'overdeck.terminal.autoCopyOnSelect';
const CTRLV_PASTE_STORAGE_KEY = 'overdeck.terminal.ctrlVPaste';

// Check if platform is Mac
const isMac = navigator.platform.toLowerCase().includes('mac');

export function XTerminal({ sessionName, token, onDisconnect, autoCopyOnSelect: autoCopyProp, embedded, wsPath = '/ws/terminal', focusKey }: XTerminalProps) {
  const focusKeyRef = useRef(focusKey);
  useEffect(() => { focusKeyRef.current = focusKey; }, [focusKey]);
  const isDark = useTheme((s) => s.resolvedTheme) !== 'light';
  const designLanguage = useDesignLanguage((s) => s.designLanguage);
  // Per-pane theme override (PAN-1520). 'auto' follows the dashboard; 'dark'/'light'
  // pin this one pane. Sessions spawned before a dashboard theme change keep
  // rendering their old Claude theme (Claude only detects via OSC 11 once, at
  // startup) — the toggle is the escape hatch for those panes.
  const themeOverrideKey = `overdeck.terminal.theme.${sessionName}`;
  const [themeOverride, setThemeOverride] = useState<'auto' | 'dark' | 'light'>(() => {
    const stored = localStorage.getItem(themeOverrideKey);
    return stored === 'dark' || stored === 'light' ? stored : 'auto';
  });
  const effectiveIsDark = themeOverride === 'auto' ? isDark : themeOverride === 'dark';
  const palette = useColorTheme((s) => s.terminalPalette(effectiveIsDark ? 'dark' : 'light'));
  const paletteRef = useRef(palette);
  paletteRef.current = palette;
  // Cycle auto → light → dark → auto. Without the 'auto' step the toggle was a
  // one-way trip out of follow mode — once clicked, a pane could never
  // auto-follow the dashboard again. Pure updater so rapid clicks compound
  // correctly; persistence is handled by the effect below.
  const cycleTheme = useCallback(() => {
    setThemeOverride((prev) => (prev === 'auto' ? 'light' : prev === 'light' ? 'dark' : 'auto'));
  }, []);
  // Persist the override, or clear it for 'auto' so the pane resumes following
  // the dashboard theme.
  useEffect(() => {
    if (themeOverride === 'auto') localStorage.removeItem(themeOverrideKey);
    else localStorage.setItem(themeOverrideKey, themeOverride);
  }, [themeOverride, themeOverrideKey]);
  const terminalRef = useRef<HTMLDivElement>(null);
  const terminalInstance = useRef<Terminal | null>(null);
  const fitAddon = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const connectionCleanupRef = useRef<(() => void) | null>(null);
  const reconnectPolicy = useRef<ReconnectPolicyState | null>(null);
  const sessionNotFoundRetried = useRef(false); // reset once data flows
  const [reconnectJitterMs] = useState(() => createReconnectJitter());
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(false);
  // Bumped on every connect() call, snapshotted by each call's async mint
  // continuation. A newer connect() (a sessionName change, a manual
  // Reconnect click, or the server-closed reconnect timer) invalidates any
  // in-flight mint from an older call, so a stale continuation that resolves
  // after being superseded never opens a second socket (review advisory,
  // PAN-1166).
  const connectGeneration = useRef(0);
  const remoteSize = useRef<{ cols: number; rows: number } | null>(null);
  const requestedSize = useRef<{ cols: number; rows: number } | null>(null);
  const readyForLiveData = useRef(false);
  // PAN-6014: a live terminal takes focus as soon as a Needs-you row asks for it.
  useEffect(() => onTerminalFocusRequest(() => focusKeyRef.current, () => readyForLiveData.current, () => terminalInstance.current?.focus()), []);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connected');
  // PAN-6445: skip the state set when the status is unchanged (live data sets 'connected' per frame).
  const connectionStatusRef = useRef<ConnectionStatus>('connected');
  const setStatusIfChanged = (next: ConnectionStatus) => {
    if (connectionStatusRef.current === next) return;
    connectionStatusRef.current = next;
    setConnectionStatus(next);
  };

  // Auto-copy state from localStorage or prop
  const [autoCopyOnSelect, setAutoCopyOnSelect] = useState(() => {
    if (autoCopyProp !== undefined) return autoCopyProp;
    const stored = localStorage.getItem(AUTOCOPY_STORAGE_KEY);
    return stored === null ? true : stored === 'true';
  });
  const autoCopyOnSelectRef = useRef(autoCopyOnSelect); // PAN-6445: connect reads this, so toggling never reconnects.

  // Ctrl+V-pastes state from localStorage (non-Mac only; Mac pastes with Cmd+V).
  // Default ON: plain Ctrl+V triggers the browser's native paste. Turned off,
  // Ctrl+V reaches the pty as a literal ^V (e.g. vim visual-block) and paste
  // falls back to Ctrl+Shift+V / the context menu.
  const [ctrlVPaste, setCtrlVPaste] = useState(() => {
    const stored = localStorage.getItem(CTRLV_PASTE_STORAGE_KEY);
    return stored == null ? true : stored === 'true';
  });
  // Read through a ref inside the custom key handler so toggling the setting
  // takes effect immediately without tearing down and recreating the terminal.
  const ctrlVPasteRef = useRef(ctrlVPaste);
  ctrlVPasteRef.current = ctrlVPaste;

  // Context menu state
  const [contextMenu, setContextMenu] = useState<ContextMenuState>({
    visible: false,
    x: 0,
    y: 0,
    canCopy: false,
  });

  // Settings panel state
  const [showSettings, setShowSettings] = useState(false);

  // Store onDisconnect in a ref to avoid reconnection loops
  const onDisconnectRef = useRef(onDisconnect);
  onDisconnectRef.current = onDisconnect;

  // Persist auto-copy setting to localStorage
  useEffect(() => {
    autoCopyOnSelectRef.current = autoCopyOnSelect;
    try {
      localStorage.setItem(AUTOCOPY_STORAGE_KEY, String(autoCopyOnSelect));
    } catch (err) {
      console.error('Failed to save auto-copy setting:', err);
    }
  }, [autoCopyOnSelect]);

  // Persist Ctrl+V-pastes setting to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(CTRLV_PASTE_STORAGE_KEY, String(ctrlVPaste));
    } catch (err) {
      console.error('Failed to save Ctrl+V paste setting:', err);
    }
  }, [ctrlVPaste]);

  const getMeasuredSize = useCallback((): { cols: number; rows: number } | null => {
    const term = terminalInstance.current;
    const fit = fitAddon.current as (FitAddon & { proposeDimensions?: () => { cols: number; rows: number } | undefined }) | null;
    if (!term || !fit) return null;
    const proposed = fit.proposeDimensions?.();
    const cols = proposed?.cols ?? term.cols;
    const rows = proposed?.rows ?? term.rows;
    if (!cols || !rows) return null;
    return { cols, rows };
  }, []);

  const sendResizeIfNeeded = useCallback(() => {
    if (!terminalRef.current?.clientWidth || !terminalRef.current.clientHeight) return; // hidden (display: none): a fit could shrink a live PTY
    // Fit the terminal to its container so xterm.js renders at the right size. Skip while the
    // user has a selection: fit() can call term.resize(), which clears it mid-drag (a1a91528).
    const term = terminalInstance.current;
    const fit = fitAddon.current;
    if (term && !term.hasSelection()) {
      try {
        fit?.fit();
      } catch {
        // fit() can throw if terminal isn't attached yet
      }
    }

    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !readyForLiveData.current) return;
    const measured = getMeasuredSize();
    if (!measured) return;
    const current = requestedSize.current;
    if (current?.cols === measured.cols && current.rows === measured.rows) return;
    requestedSize.current = measured;
    ws.send(JSON.stringify({ type: 'resize', cols: measured.cols, rows: measured.rows }));
  }, [getMeasuredSize]);

  // Copy selected text to clipboard
  const copySelection = useCallback(async () => {
    const term = terminalInstance.current;
    if (!term || !term.hasSelection()) return;

    const selection = term.getSelection();
    try {
      await navigator.clipboard.writeText(selection);
    } catch (err) {
      console.error('Failed to copy to clipboard:', err);
      // Fallback to execCommand
      const textarea = document.createElement('textarea');
      textarea.value = selection;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
      } catch (fallbackErr) {
        console.error('Fallback copy failed:', fallbackErr);
      }
      document.body.removeChild(textarea);
    }
  }, []);

  // Paste from clipboard. Used by the right-click context menu, where there is
  // no native browser `paste` event to lean on (unlike keyboard Ctrl+V/Cmd+V,
  // which xterm.js handles natively via its helper textarea's `paste` listener —
  // see handleKeyDown). This path must go through navigator.clipboard.readText(),
  // which requires the document to be focused (Chrome throws
  // "NotAllowedError: Document is not focused" otherwise) and is unsupported for
  // arbitrary page content in Firefox. Re-focus the terminal first, and surface
  // a visible, actionable error instead of failing silently. (PAN-2529)
  const pasteFromClipboard = useCallback(async () => {
    const term = terminalInstance.current;
    if (!term) return;

    // Restore focus to xterm's helper textarea — clicking a custom context-menu
    // item moves focus off the document, which makes readText() reject in Chrome.
    term.focus();

    if (!navigator.clipboard?.readText) {
      toast.error('Paste unavailable here — use Ctrl+V / Cmd+V to paste into the terminal.');
      return;
    }

    try {
      // term.paste applies bracketed paste and \n→\r; its onData sends to the socket.
      term.paste(await navigator.clipboard.readText());
    } catch (err) {
      console.error('Failed to read from clipboard:', err);
      toast.error('Could not read the clipboard — use Ctrl+V / Cmd+V to paste into the terminal.');
    }
  }, []);

  // Handle keyboard shortcuts before xterm converts them into PTY input.
  const handleKeyEvent = useCallback((event: KeyboardEvent): boolean => {
    const term = terminalInstance.current;
    if (!term) return true;

    const isCmdOrCtrl = isMac ? event.metaKey : event.ctrlKey;

    // Ctrl+C / Cmd+C: copy an active selection and tell xterm not to send ^C.
    // Without a selection, return true so Ctrl+C keeps its terminal interrupt
    // meaning.
    if (event.type === 'keydown' && isCmdOrCtrl && event.key.toLowerCase() === 'c' && term.hasSelection()) {
      event.preventDefault();
      void copySelection();
      return false;
    }

    // Ctrl+V / Cmd+V: do NOT intercept here. xterm.js handles paste natively
    // via a `paste` listener on its helper textarea, which works cross-browser
    // (including Firefox) and needs no clipboard-read permission because it
    // rides the browser's trusted paste gesture. Calling preventDefault() +
    // navigator.clipboard.readText() here suppressed that native path and broke
    // paste wherever readText() is blocked or unfocused. (PAN-2529)
    // Plain Ctrl+V on Linux/Windows reaches that native path only because the
    // Returning false tells xterm to skip the keystroke instead of swallowing
    // it as a literal ^V.
    if (!isMac && ctrlVPasteRef.current
      && event.type === 'keydown' && event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey
      && event.key.toLowerCase() === 'v') {
      return false;
    }

    return true;
  }, [copySelection]);

  // Handle context menu (right-click)
  const handleContextMenu = useCallback((event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const term = terminalInstance.current;
    if (!term) return;

    setContextMenu({
      visible: true,
      x: event.clientX,
      y: event.clientY,
      canCopy: term.hasSelection(),
    });
  }, []);

  const handleTerminalWheel = useCallback((event: WheelEvent) => {
    event.preventDefault();
    event.stopPropagation();
    return true;
  }, []);

  const handleForcedSelectionMouseDown = useCallback((event: MouseEvent) => {
    if (!event.isTrusted || event.button !== 0) return;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    // With mouse reporting off, xterm treats Shift+mousedown as "extend the
    // existing selection", so a forced Shift would swallow every plain drag.
    const term = terminalInstance.current;
    if (!term || term.modes.mouseTrackingMode === 'none') return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    event.stopPropagation();
    const synthetic = new MouseEvent('mousedown', {
      bubbles: true, cancelable: true, composed: true, view: window,
      button: event.button, buttons: event.buttons,
      clientX: event.clientX, clientY: event.clientY,
      screenX: event.screenX, screenY: event.screenY,
      detail: event.detail,
      shiftKey: true,
    });
    target.dispatchEvent(synthetic);
  }, []);

  const handleSelectionContextMouseDown = useCallback((event: MouseEvent) => {
    if (event.button !== 2 || !terminalInstance.current?.hasSelection()) return;
    // xterm clears its selection while processing a right-button mousedown.
    // Keep that event away from xterm so the context menu can still offer Copy.
    event.stopPropagation();
  }, []);

  // Close context menu
  const closeContextMenu = useCallback(() => {
    setContextMenu(prev => ({ ...prev, visible: false }));
  }, []);

  // Handle copy from context menu
  const handleContextCopy = useCallback(() => {
    copySelection();
    closeContextMenu();
  }, [copySelection, closeContextMenu]);

  // Handle paste from context menu
  const handleContextPaste = useCallback(() => {
    pasteFromClipboard();
    closeContextMenu();
  }, [pasteFromClipboard, closeContextMenu]);

  // Handle click outside context menu
  useEffect(() => {
    if (!contextMenu.visible) return;

    const handleClickOutside = () => {
      closeContextMenu();
    };

    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, [contextMenu.visible, closeContextMenu]);

  const connect = useCallback(() => {
    if (!terminalRef.current || !sessionName) return;
    const generation = ++connectGeneration.current;
    const tProf = performance.now();
    profMark(sessionName, tProf, 'connect() entered');

    // Clear any pending reconnect timer and dispose the previous connection.
    // Each retry installs connection-scoped window/document listeners, so the
    // replacement must tear those down instead of relying on the initial
    // mount's cleanup closure.
    if (reconnectTimer.current) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    const previousConnectionCleanup = connectionCleanupRef.current;
    connectionCleanupRef.current = null;
    previousConnectionCleanup?.();

    // Ensure container has dimensions before creating terminal
    const container = terminalRef.current;
    if (container.clientWidth === 0 || container.clientHeight === 0) {
      console.warn('XTerminal: Container has no size, retrying in 100ms');
      profMark(sessionName, tProf, 'container 0x0, retry in 100ms');
      reconnectTimer.current = setTimeout(() => connect(), 100);
      return;
    }
    profMark(sessionName, tProf, 'container sized', `${container.clientWidth}x${container.clientHeight}`);

    console.log('XTerminal: Creating terminal, container size:', container.clientWidth, 'x', container.clientHeight);

    // Create terminal instance if it doesn't exist, otherwise reuse
    let term = terminalInstance.current;
    let fit = fitAddon.current;

    if (!term) {
      term = new Terminal({
        cursorBlink: false,
        cursorStyle: 'bar',
        cursorInactiveStyle: 'none',
        fontSize: 14,
        fontFamily: resolveMonoFontFamily(),
        cols: 120,
        rows: 29,  // Match typical fitted size to avoid row mismatch with tmux status bar
        scrollback: 0,  // tmux is the source of truth for history; local scrollback duplicates content
        convertEol: false,  // Don't convert EOL - let escape sequences pass through raw
        scrollOnUserInput: true,
        allowProposedApi: true,
        macOptionClickForcesSelection: true,
        rightClickSelectsWord: false,
        theme: xtermTheme(paletteRef.current),
      });

      fit = new FitAddon();

      term.loadAddon(fit);
      attachWebLinks(term, sessionName);
      term.open(terminalRef.current);
      // Fit terminal to container immediately so it uses the full width
      try { fit.fit(); } catch { /* element may not be sized yet */ }

      // Render with the WebGL renderer instead of xterm's default DOM renderer.
      // The DOM renderer leaves stale background cells on Retina/HiDPI Chrome —
      // green tmux status cells smear over text until a scroll/resize forces a
      // full repaint. WebGL paints the whole grid to a single canvas, which has
      // no per-row stale-cell artifact. Must load after term.open(). If the GPU
      // context is lost (or WebGL2 is unavailable), dispose the addon and xterm
      // falls back to the DOM renderer automatically.
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        term.loadAddon(webgl);
      } catch (err) {
        console.warn('XTerminal: WebGL renderer unavailable, using DOM renderer', err);
      }

      terminalInstance.current = term;
      fitAddon.current = fit;

      // Add selection change handler for auto-copy
      let selectionTimeout: ReturnType<typeof setTimeout> | null = null;
      term.onSelectionChange(() => {
        if (!autoCopyOnSelectRef.current || !term) return;

        // Debounce to avoid copying during drag
        if (selectionTimeout) clearTimeout(selectionTimeout);
        selectionTimeout = setTimeout(() => {
          if (autoCopyOnSelectRef.current && term && term.hasSelection()) {
            const selection = term.getSelection();
            if (selection) {
              navigator.clipboard.writeText(selection).catch(err => {
                console.error('Auto-copy failed:', err);
              });
            }
          }
        }, 300);
      });

      // Add right-click handler
      terminalRef.current.addEventListener('contextmenu', handleContextMenu);
      terminalRef.current.addEventListener('mousedown', handleSelectionContextMouseDown, true);

      // Keep wheel/trackpad gestures contained inside the terminal surface so
      // outer browser/app-shell handlers (like chat-input history navigation)
      // never consume them while the pointer is over the terminal.
      term.attachCustomWheelEventHandler(handleTerminalWheel);

      // Plain Ctrl+V on Linux/Windows: xterm.js would otherwise consume the
      // keystroke and send a literal ^V (0x16) to the pty, so the browser's
      // native paste never fires and only Ctrl+Shift+V pastes — while the
      // context menu already advertises Ctrl+V. Returning false makes xterm
      // skip the event WITHOUT preventDefault, so the browser delivers its
      // trusted `paste` event to xterm's helper textarea and the native paste
      // path handles it (no clipboard-read permission needed — PAN-2529).
      // Trade-off: the pty app then never receives a literal ^V (e.g. vim
      // visual-block), so the "Ctrl+V pastes clipboard" terminal setting
      // (default on, read via ctrlVPasteRef) lets users restore the raw
      // keystroke. macOS is left alone — Cmd+V is the paste gesture there and
      // Ctrl+V keeps its terminal meaning.
      term.attachCustomKeyEventHandler(handleKeyEvent);

      // On Linux/non-Mac, xterm only forces selection through mouse-reporting mode
      // when Shift is held. While the pty app has mouse reporting on, plain
      // drag-selection disappears, so re-dispatch primary-button mousedown with
      // shiftKey to force selection mode. With reporting off the handler steps
      // aside and xterm selects normally.
      terminalRef.current.addEventListener('mousedown', handleForcedSelectionMouseDown, true);

      // Wheel/trackpad gestures stay inside the terminal surface. xterm still
      // handles the terminal-facing semantics, but the browser/app shell must not
      // see the gesture or reinterpret it as page scroll / chat history.

      // Register input/resize handlers once per terminal instance.
      // Using wsRef.current ensures they always send to the current WebSocket,
      // even after reconnects — this avoids accumulating duplicate handlers
      // that would send each keystroke multiple times.
      term.onData((data: string) => {
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(data);
        }
      });
    }

    // Connect to WebSocket on same port as the page (frontend and API are served together)
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let wsUrl = `${protocol}//${window.location.host}${wsPath}?session=${encodeURIComponent(sessionName)}&heartbeat=1`;
    if (token) {
      wsUrl += `&token=${encodeURIComponent(token)}`;
    }

    // The upgrade requires the session cookie (PAN-1166 ws-auth.ts gate), so the
    // mint must complete before the socket is opened. `connect()` stays a plain
    // (non-async) useCallback for its React identity, with this async tail as a
    // fire-and-forget continuation guarded by mountedRef (unmount) and the
    // captured `generation` (a newer connect() superseded this one — e.g. a
    // sessionName change or a manual Reconnect while the first mint is still
    // in flight) so a stale continuation never opens a second socket or
    // touches disposed state.
    void (async () => {
      try {
        await ensureDashboardSession();
      } catch (err) {
        if (!mountedRef.current || generation !== connectGeneration.current) return;
        if (err instanceof DashboardSessionUnauthorizedError) {
          setStatusIfChanged('failed');
          return;
        }
        // Any other mint error falls through to the existing reconnect policy.
        const now = Date.now();
        const policy = reconnectPolicy.current ?? { attempt: 0, windowStartedAt: now };
        reconnectPolicy.current = policy;
        const delay = nextReconnectDelay(policy, now, reconnectJitterMs);
        if (delay !== null) {
          policy.attempt += 1;
          setStatusIfChanged('reconnecting');
          reconnectTimer.current = setTimeout(() => connect(), delay);
        } else {
          setStatusIfChanged('failed');
        }
        return;
      }
      if (!mountedRef.current || generation !== connectGeneration.current) return;

      profMark(sessionName, tProf, 'new WebSocket()');
      const ws = new WebSocket(wsUrl);
    // IMPORTANT: Use arraybuffer for synchronous binary processing
    // Default 'blob' requires async handling which can cause out-of-order writes
    ws.binaryType = 'arraybuffer';
    // PAN-6445: one streaming decoder per socket keeps a UTF-8 character split across frames intact.
    const decoder = new TextDecoder('utf-8');
    wsRef.current = ws;

    ws.onopen = () => {
      profMark(sessionName, tProf, 'ws.onopen');
      console.log('XTerminal: WebSocket opened');
      readyForLiveData.current = false;
      remoteSize.current = null;

      const measured = getMeasuredSize() ?? { cols: term!.cols, rows: term!.rows };
      requestedSize.current = measured;
      console.log('XTerminal: Sending attach dimensions:', measured.cols, 'x', measured.rows);
      ws.send(JSON.stringify({ type: 'attach', cols: measured.cols, rows: measured.rows }));
      profMark(sessionName, tProf, 'attach sent', `${measured.cols}x${measured.rows}`);
    };

    // DEBUG: Enable detailed logging to diagnose terminal corruption
    // Set localStorage.setItem('DEBUG_TERMINAL', '1') to enable
    const DEBUG_TERMINAL = localStorage.getItem('DEBUG_TERMINAL') === '1';
    let debugMsgCount = 0;
    const debugLog: string[] = [];

    // Helper to show escape sequences in readable form
    const escapeForLog = (str: string): string => {
      return str.replace(/[\x00-\x1f\x7f-\xff]/g, (c) => {
        const code = c.charCodeAt(0);
        if (code === 0x1b) return '\\e';
        if (code === 0x0a) return '\\n';
        if (code === 0x0d) return '\\r';
        return `\\x${code.toString(16).padStart(2, '0')}`;
      });
    };

    if (DEBUG_TERMINAL) {
      console.log('XTerminal: Debug logging enabled. Messages will be logged to console and window.terminalDebugLog');
      (window as any).terminalDebugLog = debugLog;
      (window as any).showTerminalDebug = () => {
        debugLog.forEach(entry => console.log(entry));
      };
    }

    // Write live PTY data directly to xterm.js — its internal WriteBuffer
    // handles pacing (yields ~every 12ms so the browser can process keystrokes
    // and other events between parse chunks). The previous approach gated writes
    // behind an `isWriting` flag, creating a snowball: data accumulated while
    // xterm.js parsed the current batch, producing an ever-larger next batch
    // that blocked the main thread and caused multi-second typing lag.
    const queueLiveData = (data: string) => {
      reconnectPolicy.current = null;
      setStatusIfChanged('connected');
      if (!term) return;
      if (DEBUG_TERMINAL) {
        console.log(`XTerminal-debug: WRITE len=${data.length}`);
      }
      term.write(data);
    };

    let firstMessageLogged = false;
    let firstLiveByteLogged = false;
    ws.onmessage = (event) => {
      if (!firstMessageLogged) {
        firstMessageLogged = true;
        profMark(sessionName, tProf, 'first ws message received');
      }
      let dataStr = '';

      // Normalize data to string
      if (event.data instanceof ArrayBuffer) {
        dataStr = decoder.decode(new Uint8Array(event.data), { stream: true });
      } else if (typeof event.data === 'string') {
        dataStr = event.data;
      }

      const control = dataStr.startsWith(TERMINAL_CONTROL_PREFIX) ? parseTerminalControlFrame(dataStr) : null;
      // A heartbeat ping is not real traffic from the session; resetting the
      // one-shot 4404 retry latch on it would let a connection that pings
      // during the respawn wait retry 4404 more than once (PAN-4434).
      if (control?.type !== 'ping') sessionNotFoundRetried.current = false;

      // DEBUG: Log incoming data
      if (DEBUG_TERMINAL) {
        debugMsgCount++;
        const logEntry = `[${new Date().toISOString()}] RECV #${debugMsgCount} len=${dataStr.length}\n  DATA: ${escapeForLog(dataStr).slice(0, 500)}${dataStr.length > 500 ? '...' : ''}`;
        debugLog.push(logEntry);
        if (debugMsgCount <= 20 || debugMsgCount % 100 === 0) {
          console.log(`XTerminal-debug: RECV #${debugMsgCount} len=${dataStr.length}`);
        }
      }

      if (dataStr.startsWith(TERMINAL_CONTROL_PREFIX)) {
        if (control?.type === 'snapshot') {
          profMark(sessionName, tProf, 'snapshot decoded', `cols=${control.cols} rows=${control.rows} bytes=${control.data.length}`);
          remoteSize.current = { cols: control.cols, rows: control.rows };
          requestedSize.current = { cols: control.cols, rows: control.rows };
          readyForLiveData.current = false;

          const resettable = term as Terminal & { reset?: () => void };
          resettable.reset?.();
          term!.resize(control.cols, control.rows);
          // Kick off snapshot write; don't wait for xterm.js callback to send ready.
          // In background tabs xterm.js's setTimeout-based parser stalls, which would
          // let the server's pending buffer grow unbounded and then flood us on resume.
          const tWrite = performance.now();
          term!.write(control.data, () => {
            profMark(sessionName, tProf, 'snapshot xterm-parse done', `took=${(performance.now() - tWrite).toFixed(1)}ms`);
            term!.scrollToBottom();
            if (focusKeyRef.current && useTerminalFocusRequest.getState().consume(focusKeyRef.current)) term!.focus();
            readyForLiveData.current = true;
            sendResizeIfNeeded();
          });
          reconnectPolicy.current = null;
          setStatusIfChanged('connected');
          ws.send(JSON.stringify({ type: 'ready' }));
          profMark(sessionName, tProf, 'ready sent');
          return;
        }

        if (control?.type === 'size') {
          remoteSize.current = { cols: control.cols, rows: control.rows };
          if (term!.cols !== control.cols || term!.rows !== control.rows) {
            term!.resize(control.cols, control.rows);
          }
          return;
        }

        if (control?.type === 'ping') {
          ws.send(TERMINAL_PONG_MESSAGE);
          return;
        }
        if (control !== null) return; // unknown control frames never reach xterm (PAN-4434)
      }

      if (!firstLiveByteLogged) {
        firstLiveByteLogged = true;
        profMark(sessionName, tProf, 'first live data byte', `len=${dataStr.length}`);
      }
      queueLiveData(dataStr);
    };

    ws.onclose = (event) => {
      console.log('XTerminal: WebSocket closed', event.code, event.reason);

      // A close callback may already be queued when React unmounts the
      // component. Ignore it so the stale connection cannot schedule another
      // socket or update disposed terminal state.
      if (!mountedRef.current) return;

      // 4404 = session not found. Retry once (a respawn may still be bringing the pane up);
      // a second 4404 in a row means the session is gone — retrying further just hammers the server.
      if (event.code === 4404 && !sessionNotFoundRetried.current) {
        sessionNotFoundRetried.current = true;
        setStatusIfChanged('reconnecting');
        reconnectTimer.current = setTimeout(() => connect(), SESSION_NOT_FOUND_RETRY_MS);
        return;
      }
      if (event.code === 4404) {
        term!.writeln(`\r\n\x1b[33m● Session \x1b[1m${sessionName}\x1b[0m\x1b[33m has ended.\x1b[0m`);
        onDisconnectRef.current?.();
        return;
      }

      // 4503 = the dashboard is intentionally restarting. Retry with the same
      // patient policy as an unexpected close, but tell the operator it is planned.
      const retryStatus: ConnectionStatus = event.code === SERVER_RESTARTING_CLOSE_CODE
        ? 'restarting'
        : 'reconnecting';

      // For normal close (1000) or unexpected close, attempt reconnection.
      // The server sends 1000 when the PTY exits, which can happen if the
      // tmux session is killed and recreated during workspace setup retries.
      const now = Date.now();
      const policy = reconnectPolicy.current ?? { attempt: 0, windowStartedAt: now };
      reconnectPolicy.current = policy;
      const delay = nextReconnectDelay(policy, now, reconnectJitterMs);

      if (delay !== null) {
        policy.attempt += 1;
        setStatusIfChanged(retryStatus);

        reconnectTimer.current = setTimeout(() => {
          connect();
        }, delay);
      } else {
        setStatusIfChanged('failed');
      }
    };

    ws.onerror = (error) => {
      console.error('WebSocket error:', error);
    };

    const handleResize = debounce(() => {
      if (ws.readyState === WebSocket.OPEN) {
        sendResizeIfNeeded();
      }
    }, 200);
    window.addEventListener('resize', handleResize);

    // If the tab was hidden while a snapshot was being written, xterm.js's
    // setTimeout-driven parser stalls and the ready message never goes out.
    // Force it through on visibility restore so the server flushes its buffer
    // promptly instead of dumping hours of backlog at once.
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && !readyForLiveData.current && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ready' }));
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const cleanupConnection = () => {
      window.removeEventListener('resize', handleResize);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      ws.onopen = null;
      ws.onclose = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.close();
      if (wsRef.current === ws) {
        wsRef.current = null;
        readyForLiveData.current = false;
      }
    };
    connectionCleanupRef.current = cleanupConnection;
    })();
  }, [sessionName, token, wsPath, reconnectJitterMs, handleKeyEvent, handleContextMenu, handleTerminalWheel, handleForcedSelectionMouseDown, handleSelectionContextMouseDown, getMeasuredSize, sendResizeIfNeeded]);
  connectRef.current = connect;

  useEffect(() => {
    const tMount = performance.now();
    profMark(sessionName, tMount, 'XTerminal mount effect');
    // Defer connect by one tick and guard it with a cancelled flag. React
    // StrictMode (dev) double-invokes effects mount→unmount→mount synchronously;
    // connecting synchronously (the previous approach) opened a WebSocket and
    // created an xterm instance on EACH invocation, then tore it down — three
    // full connect/teardown cycles per Terminal-view switch, with two
    // "WebSocket closed before the connection is established" warnings and a
    // reconnect flash before the surviving mount finally attached. Deferring
    // lets the intervening unmount cancel the throwaway connects so only the
    // last mount actually connects. setTimeout(0) (vs the old 50ms) keeps the
    // cold-path latency win; connect()'s own clientWidth/Height check still
    // covers the rare container-not-yet-sized case via its 100ms retry.
    let cancelled = false;
    mountedRef.current = true;
    const timer = setTimeout(() => {
      if (!cancelled) connect();
    }, 0);
    return () => {
      cancelled = true;
      mountedRef.current = false;
      clearTimeout(timer);
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      const cleanupConnection = connectionCleanupRef.current;
      connectionCleanupRef.current = null;
      cleanupConnection?.();
      terminalRef.current?.removeEventListener('mousedown', handleForcedSelectionMouseDown, true);
      terminalRef.current?.removeEventListener('mousedown', handleSelectionContextMouseDown, true);
      terminalRef.current?.removeEventListener('contextmenu', handleContextMenu);
      readyForLiveData.current = false;
      terminalInstance.current?.dispose();
      terminalInstance.current = null;
      fitAddon.current = null;
    };
  }, [connect, sessionName, handleContextMenu, handleForcedSelectionMouseDown, handleSelectionContextMouseDown]);

  useEffect(() => {
    const debouncedFit = debounce(() => {
      sendResizeIfNeeded();
    }, 200);

    const resizeObserver = new ResizeObserver(debouncedFit);

    if (terminalRef.current) {
      resizeObserver.observe(terminalRef.current);
    }

    return () => {
      resizeObserver.disconnect();
    };
  }, [sendResizeIfNeeded]);

  // Recolor a live terminal when the effective palette changes — the app
  // theme toggles (PAN-1561), the per-pane override is flipped (PAN-1520),
  // or the selected color theme for that slot changes (PAN-4644) — without
  // remounting the terminal.
  useEffect(() => {
    if (terminalInstance.current) {
      terminalInstance.current.options.theme = xtermTheme(palette);
    }
  }, [palette]);

  // Re-font a live terminal when the Overdeck Theme (Ledger/Broadsheet)
  // changes — resolveMonoFontFamily() only ran once, at Terminal construction,
  // so without this effect an open terminal kept the font of whichever theme
  // was active when it was created (PAN-3410 review finding — correctness).
  useEffect(() => {
    if (terminalInstance.current) {
      terminalInstance.current.options.fontFamily = resolveMonoFontFamily();
    }
  }, [designLanguage]);

  const handleClick = () => {
    terminalInstance.current?.focus();
  };

  const handleReconnect = () => {
    reconnectPolicy.current = null;
    setStatusIfChanged('reconnecting');
    connectRef.current?.();
  };

  return (
    <div className="relative h-full min-h-0 w-full min-w-0 overflow-hidden">
      {/* Top-right controls. The theme toggle is always available (PAN-1520);
          the settings gear is hidden when embedded (the host owns the chrome). */}
      <div className="absolute top-2 right-2 z-10 flex gap-2">
        <button
          onClick={cycleTheme}
          className="p-1.5 rounded bg-card/80 hover:bg-accent/80 text-muted-foreground transition-colors"
          title={`Terminal theme: ${
            themeOverride === 'auto' ? `auto (following ${isDark ? 'dark' : 'light'})` : themeOverride
          } — click to switch to ${
            themeOverride === 'auto' ? 'light' : themeOverride === 'light' ? 'dark' : 'auto'
          }`}
          aria-label="Cycle terminal theme: auto, light, or dark"
        >
          {themeOverride === 'auto'
            ? <SunMoon className="w-4 h-4" />
            : effectiveIsDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
        </button>
        {!embedded && (
          <button
            onClick={() => setShowSettings(!showSettings)}
            className="p-1.5 rounded bg-card/80 hover:bg-accent/80 text-muted-foreground transition-colors"
            title="Terminal settings"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
          </button>
        )}
      </div>

      {/* Settings panel */}
      {!embedded && showSettings && (
        <div className="absolute top-10 right-2 z-20 w-64 p-3 rounded-lg bg-card border border-border shadow-xl">
          <h3 className="text-sm font-semibold text-foreground mb-3">Terminal Settings</h3>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={autoCopyOnSelect}
              onChange={(e) => setAutoCopyOnSelect(e.target.checked)}
              className="w-4 h-4 rounded border-border bg-input text-primary focus:ring-primary"
            />
            <span className="text-sm text-muted-foreground">Auto-copy on selection</span>
          </label>
          <p className="text-xs text-muted-foreground mt-2">
            Automatically copy selected text to clipboard
          </p>
          {!isMac && (
            <>
              <label className="flex items-center gap-2 cursor-pointer mt-3">
                <input
                  type="checkbox"
                  checked={ctrlVPaste}
                  onChange={(e) => setCtrlVPaste(e.target.checked)}
                  className="w-4 h-4 rounded border-border bg-input text-primary focus:ring-primary"
                />
                <span className="text-sm text-muted-foreground">Ctrl+V pastes clipboard</span>
              </label>
              <p className="text-xs text-muted-foreground mt-2">
                Uncheck to send Ctrl+V to the terminal instead (e.g. vim visual-block).
                Ctrl+Shift+V and right-click always paste.
              </p>
            </>
          )}
        </div>
      )}

      {/* Terminal container */}
      <div
        ref={terminalRef}
        className="absolute inset-0 xterm-host"
        onClick={handleClick}
        tabIndex={0}
        style={{
          backgroundColor: palette.background,
          overflow: 'hidden',
          outline: 'none',
        }}
      />

      {connectionStatus !== 'connected' && (
        <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-auto flex items-center gap-3 rounded-lg border border-border bg-card/90 px-4 py-2 text-sm text-muted-foreground shadow-lg backdrop-blur-sm"
          >
            <span>
              {connectionStatus === 'failed'
                ? 'Connection unavailable.'
                : connectionStatus === 'restarting'
                  ? 'Dashboard restarting — reconnecting automatically…'
                  : 'Connection lost — reconnecting…'}
            </span>
            {connectionStatus === 'failed' && (
              <button
                type="button"
                onClick={handleReconnect}
                className="rounded-md border border-border bg-muted px-3 py-1 text-sm text-foreground transition-colors hover:bg-accent"
              >
                Reconnect
              </button>
            )}
          </div>
        </div>
      )}

      {/* Context menu */}
      {contextMenu.visible && (
        <div
          className="fixed z-50 min-w-[120px] py-1 rounded-lg bg-card border border-border shadow-xl"
          style={{
            left: contextMenu.x,
            top: contextMenu.y,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {contextMenu.canCopy && (
            <button
              onClick={handleContextCopy}
              className="w-full px-4 py-2 text-left text-sm text-foreground hover:bg-card transition-colors flex items-center gap-2"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
              </svg>
              Copy
              <span className="ml-auto text-xs text-muted-foreground">
                {isMac ? '⌘C' : 'Ctrl+C'}
              </span>
            </button>
          )}
          <button
            onClick={handleContextPaste}
            className="w-full px-4 py-2 text-left text-sm text-foreground hover:bg-card transition-colors flex items-center gap-2"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
            </svg>
            Paste
            <span className="ml-auto text-xs text-muted-foreground">
              {isMac ? '⌘V' : 'Ctrl+V'}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
