/**
 * The docked DevTools relay (PAN-6049 WI-2, browser epic P13). Carries Chrome DevTools Protocol
 * JSON between one DevTools frontend WebSocket and one CDP session attached to the tab's page,
 * through Playwright's existing pipe to Chromium. No Chromium debugging port is opened (D-2).
 *
 * The page session comes from `page.context().newCDPSession(page)`; its in-process server-side
 * session (`CRSession`) is reached through `context._connection.toImpl(...)._session`, because
 * only that object can register the flattened child sessions (out-of-process iframes, workers)
 * the frontend attaches to. Never send on Playwright's ROOT session: `Target.attachToTarget`
 * there crashed the Node process with `Duplicate target` (probe P-3a, D-4). A slow test pins the
 * shape to the installed playwright-core; when the shape check fails the caller reports
 * `devtools_unsupported`.
 *
 * Frontend messages for the methods in BLOCKED_METHODS are refused (D-13); INERT_METHODS answer
 * `{}` without reaching Chromium. The readiness signal is the first successful page-level
 * `DOM.getDocument` result; a pending Inspect is delivered right after it (D-12).
 */
import type { BrowserContext, CDPSession, Page } from 'playwright-core';

/** Largest frontend message the relay accepts (D-10); a bigger one closes the socket with 1009. */
export const DEVTOOLS_MAX_CLIENT_MESSAGE_BYTES = 16 * 1024 * 1024;

/** Frontend calls refused on page and child sessions (D-13). */
export const BLOCKED_METHODS: ReadonlySet<string> = new Set([
  'Browser.close',
  'Browser.crash',
  'Browser.crashGpuProcess',
  'Browser.setDownloadBehavior',
  'Browser.grantPermissions',
  'Browser.resetPermissions',
  'Browser.setPermission',
  'Target.attachToBrowserTarget',
  'Target.closeTarget',
  'Target.createTarget',
  'Target.createBrowserContext',
  'Target.disposeBrowserContext',
  'Target.exposeDevToolsProtocol',
  // PAN-6048 D-24: DevTools never loads, removes or drives extensions, nor reads or writes their storage.
  'Extensions.loadUnpacked',
  'Extensions.uninstall',
  'Extensions.triggerAction',
  'Extensions.getStorageItems',
  'Extensions.setStorageItems',
  'Extensions.removeStorageItems',
  'Extensions.clearStorageItems',
]);

/** Frontend calls answered `{}` without reaching Chromium (the pane already streams the page). */
export const INERT_METHODS: ReadonlySet<string> = new Set([
  'Page.startScreencast',
  'Page.stopScreencast',
  'Page.screencastFrameAck',
]);

/** Playwright's in-process CDP session (`CRSession`). */
export interface RawCrSession {
  readonly _sessionId: string;
  send(method: string, params?: object): Promise<unknown>;
  createChildSession(sessionId: string, listener: (method: string, params: unknown) => void): RawCrSession;
  dispose(): void;
}

/** Playwright's server-side `_CDPSession`: emits `event` ({ method, params }) and `close`. */
interface RawCdpImpl {
  on(event: string, listener: (...args: ReadonlyArray<never>) => void): unknown;
  readonly _session: RawCrSession;
}

export interface RawCdpSession {
  readonly impl: RawCdpImpl;
  readonly session: RawCrSession;
}

const isFunction = (value: unknown): boolean => typeof value === 'function';

/**
 * The in-process session behind a public `CDPSession`, or null when this playwright-core does not
 * have the shape the relay needs. Never throws.
 */
export function resolveRawSession(context: BrowserContext, session: CDPSession): RawCdpSession | null {
  try {
    const connection = (context as unknown as { readonly _connection?: { readonly toImpl?: unknown } })._connection;
    if (!connection || !isFunction(connection.toImpl)) return null;
    const impl = (connection.toImpl as (client: unknown) => unknown)(session) as Partial<RawCdpImpl> | undefined;
    if (!impl || !isFunction(impl.on)) return null;
    const raw = impl._session as Partial<RawCrSession> | undefined;
    if (
      !raw ||
      !isFunction(raw.send) ||
      !isFunction(raw.createChildSession) ||
      !isFunction(raw.dispose) ||
      typeof raw._sessionId !== 'string'
    ) {
      return null;
    }
    return { impl: impl as RawCdpImpl, session: raw as RawCrSession };
  } catch {
    return null;
  }
}

export interface DevToolsRelay {
  /** One frontend text message; `too_big` means the caller closes the socket with 1009. */
  handleClientText(text: string): 'ok' | 'too_big';
  /** Selects the node in the Elements panel now, or right after the readiness signal. */
  inspect(backendNodeId: number): void;
  /** Detaches the page session (a paused page resumes). Idempotent. */
  close(): Promise<void>;
}

export interface OpenDevToolsRelayInput {
  readonly page: Page;
  /** Sends one text message to the frontend. */
  readonly send: (text: string) => void;
  /** The page closed or Chromium detached the session; fired once, never after `close()`. */
  readonly onClosed: (reason: 'page_replaced') => void;
}

interface ClientMessage {
  readonly id: number;
  readonly method: string;
  readonly params?: object;
  readonly sessionId?: string;
}

function parseClientMessage(text: string): ClientMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const message = value as Record<string, unknown>;
  if (typeof message.id !== 'number' || typeof message.method !== 'string') return null;
  if (message.params !== undefined && (typeof message.params !== 'object' || message.params === null)) return null;
  if (message.sessionId !== undefined && typeof message.sessionId !== 'string') return null;
  return message as unknown as ClientMessage;
}

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export async function openDevToolsRelay(input: OpenDevToolsRelayInput): Promise<DevToolsRelay | { unsupported: true }> {
  const { page, send } = input;
  const cdp = await page.context().newCDPSession(page);
  const raw = resolveRawSession(page.context(), cdp);
  if (!raw) {
    await cdp.detach().catch(() => undefined);
    return { unsupported: true };
  }

  const pageSessionId = raw.session._sessionId;
  const children = new Map<string, RawCrSession>();
  let closed = false;
  let ready = false;
  let pendingInspect: number | null = null;

  const write = (message: object) => {
    if (!closed) send(JSON.stringify(message));
  };

  const sessionOf = (sessionId: string): RawCrSession | undefined =>
    sessionId === pageSessionId ? raw.session : children.get(sessionId);

  const route = (sessionId: string, method: string, params: unknown) => {
    if (closed) return;
    const event = params as { readonly sessionId?: unknown } | undefined;
    if (method === 'Target.attachedToTarget' && typeof event?.sessionId === 'string' && !children.has(event.sessionId)) {
      const childId = event.sessionId;
      const parent = sessionOf(sessionId);
      if (parent) children.set(childId, parent.createChildSession(childId, (m, p) => route(childId, m, p)));
    } else if (method === 'Target.detachedFromTarget' && typeof event?.sessionId === 'string') {
      children.get(event.sessionId)?.dispose();
      children.delete(event.sessionId);
    }
    write(sessionId === pageSessionId ? { method, params } : { method, params, sessionId });
  };

  const deliverInspect = (backendNodeId: number) =>
    write({ method: 'Overlay.inspectNodeRequested', params: { backendNodeId } });

  let notified = false;
  const pageGone = () => {
    if (closed || notified) return;
    notified = true;
    input.onClosed('page_replaced');
  };

  raw.impl.on('event', ((event: { readonly method: string; readonly params: unknown }) =>
    route(pageSessionId, event.method, event.params)) as never);
  raw.impl.on('close', pageGone as never);
  page.once('close', pageGone);

  const dispatch = async (message: ClientMessage) => {
    const { id, method, params, sessionId } = message;
    const echo = sessionId === undefined ? {} : { sessionId };
    const target = sessionId === undefined ? raw.session : children.get(sessionId);
    if (!target) {
      write({ id, ...echo, error: { code: -32001, message: 'Session not found' } });
      return;
    }
    if (BLOCKED_METHODS.has(method)) {
      write({ id, ...echo, error: { code: -32000, message: `Overdeck's docked DevTools does not allow ${method}` } });
      return;
    }
    if (INERT_METHODS.has(method)) {
      write({ id, ...echo, result: {} });
      return;
    }
    let result: unknown;
    try {
      result = await target.send(method, params);
    } catch (cause) {
      write({ id, ...echo, error: { code: -32000, message: errorMessage(cause) } });
      return;
    }
    write({ id, ...echo, result: result ?? {} });
    if (!ready && sessionId === undefined && method === 'DOM.getDocument') {
      ready = true;
      if (pendingInspect !== null) {
        const backendNodeId = pendingInspect;
        pendingInspect = null;
        deliverInspect(backendNodeId);
      }
    }
  };

  let closing: Promise<void> | null = null;

  return {
    handleClientText(text) {
      if (Buffer.byteLength(text) > DEVTOOLS_MAX_CLIENT_MESSAGE_BYTES) return 'too_big';
      if (closed) return 'ok';
      const message = parseClientMessage(text);
      if (message) void dispatch(message);
      return 'ok';
    },
    inspect(backendNodeId) {
      if (closed) return;
      if (ready) deliverInspect(backendNodeId);
      else pendingInspect = backendNodeId;
    },
    close() {
      if (closing) return closing;
      closed = true;
      page.off('close', pageGone);
      for (const child of children.values()) child.dispose();
      children.clear();
      // Playwright sends Runtime.runIfWaitingForDebugger, then Target.detachFromTarget (P-10).
      closing = cdp.detach().catch(() => undefined);
      return closing;
    },
  };
}
