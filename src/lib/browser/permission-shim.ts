/**
 * The permission shim (PAN-6044, PRD §5.9, D-7). Headless Chromium never asks the user for a
 * permission and CDP has no "permission requested" event, so a script added to every document
 * of the tab (page world) wraps the five permission APIs: before calling the original it asks
 * the host through a CDP binding and waits for an answer.
 *
 * - The origin is never taken from the page's payload: it is the origin of the tab's main
 *   frame at that moment (Chromium keys delegated permissions by the top-level origin).
 * - A stored or session decision answers at once. Otherwise the request joins the tab's FIFO
 *   queue (a second request for the same origin and permission joins the first); the head is
 *   published on the snapshot (`permissionRequest`) and as a `siteState` event.
 * - An answer applies the decision (Playwright grants, site-permissions.ts) and then releases
 *   the page, which calls the original API: allowed → it succeeds; blocked → it fails natively.
 * - A request not answered in 60 s, and every request when the main frame navigates to a new
 *   document, is dismissed (released with nothing stored).
 * - `getDisplayMedia` always rejects with NotAllowedError (screen capture arrives with P16).
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { BROWSER_SITE_PERMISSIONS, type BrowserPermissionRequest, type BrowserSitePermission } from '@overdeck/contracts';

import type { ServerTab } from './host-types.js';

export const PERMISSION_REQUEST_TIMEOUT_MS = 60_000;
/** The most page calls one queued request holds; later ones are released at once (no decision). */
export const PERMISSION_WAITERS_PER_REQUEST = 32;

const NAME_SUFFIX = randomBytes(6).toString('hex');
/** Per host process, so a page cannot guess the binding of another Overdeck. */
export const PERMISSION_BINDING = `__overdeck_permission_${NAME_SUFFIX}`;
export const PERMISSION_RESOLVER = `__overdeck_permission_resolve_${NAME_SUFFIX}`;

const MAC_MEDIA_NOTE = 'macOS may also ask you to allow camera and microphone access for the Overdeck server.';

/** The page-world script. It must not depend on a secure context (crypto.randomUUID). */
export function shimSource(binding: string, resolver: string): string {
  return `(() => {
  const binding = globalThis[${JSON.stringify(binding)}];
  if (typeof binding !== 'function' || Object.prototype.hasOwnProperty.call(globalThis, ${JSON.stringify(resolver)})) return;
  const pending = new Map();
  let counter = 0;
  Object.defineProperty(globalThis, ${JSON.stringify(resolver)}, {
    value: (id) => { const resolve = pending.get(id); pending.delete(id); if (resolve) resolve(); },
  });
  const ask = (permission) => new Promise((resolve) => {
    const id = String(++counter) + '-' + Math.random().toString(36).slice(2);
    pending.set(id, resolve);
    binding(JSON.stringify({ id, permission }));
  });
  const replace = (target, name, make) => {
    const original = target && target[name];
    if (typeof original !== 'function') return;
    Object.defineProperty(target, name, { configurable: true, writable: true, value: make(original) });
  };
  if (typeof MediaDevices === 'function') {
    replace(MediaDevices.prototype, 'getUserMedia', (original) => async function (constraints) {
      const wanted = constraints || {};
      if (wanted.video) await ask('camera');
      if (wanted.audio) await ask('microphone');
      return original.apply(this, arguments);
    });
    replace(MediaDevices.prototype, 'getDisplayMedia', () => function () {
      return Promise.reject(new DOMException('Screen capture is not available in this browser.', 'NotAllowedError'));
    });
  }
  if (typeof Geolocation === 'function') {
    replace(Geolocation.prototype, 'getCurrentPosition', (original) => function () {
      const args = arguments;
      ask('geolocation').then(() => original.apply(this, args));
    });
    const watches = new Map();
    let nextWatch = 0;
    replace(Geolocation.prototype, 'watchPosition', (original) => function () {
      const args = arguments;
      const id = ++nextWatch;
      watches.set(id, null);
      ask('geolocation').then(() => { if (watches.has(id)) watches.set(id, original.apply(this, args)); });
      return id;
    });
    replace(Geolocation.prototype, 'clearWatch', (original) => function (id) {
      const real = watches.get(id);
      watches.delete(id);
      if (real !== null && real !== undefined) original.call(this, real);
    });
  }
  if (typeof Notification === 'function') {
    replace(Notification, 'requestPermission', (original) => function () {
      const args = arguments;
      return ask('notifications').then(() => original.apply(Notification, args));
    });
  }
  if (typeof Clipboard === 'function') {
    for (const name of ['readText', 'read']) {
      replace(Clipboard.prototype, name, (original) => async function () {
        await ask('clipboard-read');
        return original.apply(this, arguments);
      });
    }
  }
})();`;
}

type Decision = 'allow' | 'block';

export interface PermissionShimDeps {
  /** A stored or session decision for the tab's profile, or null for "Ask". */
  readonly decision: (origin: string, permission: BrowserSitePermission) => Promise<Decision | null>;
  /** Stores an answer (a row when `remember`, else a session decision) and re-applies grants. */
  readonly record: (origin: string, permission: BrowserSitePermission, decision: Decision, remember: boolean) => Promise<void>;
  /** Publishes the head of the queue on the snapshot, or null. */
  readonly publish: (request: BrowserPermissionRequest | null) => Promise<void>;
  readonly platform: NodeJS.Platform;
  readonly now: () => number;
  readonly newRequestId?: () => string;
  readonly warn: (message: string, error?: unknown) => void;
}

export interface PermissionShim {
  /** Answers a queued request; false when no request with that id is pending. */
  readonly answer: (requestId: string, decision: Decision | 'dismiss', remember: boolean) => Promise<boolean>;
  readonly dispose: () => void;
}

interface Waiter {
  readonly id: string;
  readonly contextId: number;
}

interface QueuedRequest {
  readonly request: BrowserPermissionRequest;
  readonly waiters: Waiter[];
  readonly timer: ReturnType<typeof setTimeout>;
}

const isPermission = (value: unknown): value is BrowserSitePermission =>
  (BROWSER_SITE_PERMISSIONS as readonly unknown[]).includes(value);

/** The origin of an http(s) URL, else null. */
const originOf = (url: string): string | null => {
  const parsed = URL.parse(url);
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.origin : null;
};

type ShimTab = Pick<ServerTab, 'page' | 'cdp'>;

export async function installPermissionShim(tab: ShimTab, deps: PermissionShimDeps): Promise<PermissionShim> {
  const queue: QueuedRequest[] = [];
  const newRequestId = deps.newRequestId ?? randomUUID;
  let disposed = false;

  const release = (waiters: readonly Waiter[]) => {
    for (const waiter of waiters) {
      void tab.cdp
        .send('Runtime.evaluate', {
          expression: `globalThis[${JSON.stringify(PERMISSION_RESOLVER)}]?.(${JSON.stringify(waiter.id)})`,
          contextId: waiter.contextId,
        })
        // A page that navigated away has no context left to release.
        .catch(() => undefined);
    }
  };

  const publishHead = () =>
    void deps.publish(queue[0]?.request ?? null).catch((error: unknown) => deps.warn('[browser] permission request publish failed:', error));

  const remove = (entry: QueuedRequest) => {
    const index = queue.indexOf(entry);
    if (index === -1) return false;
    clearTimeout(entry.timer);
    const wasHead = index === 0;
    queue.splice(index, 1);
    release(entry.waiters);
    if (wasHead) publishHead();
    return true;
  };

  const enqueue = (origin: string, permission: BrowserSitePermission, waiter: Waiter) => {
    const joined = queue.find((entry) => entry.request.origin === origin && entry.request.permission === permission);
    if (joined) {
      // A page that calls the binding in a loop cannot grow the queue without bound.
      if (joined.waiters.length >= PERMISSION_WAITERS_PER_REQUEST) return release([waiter]);
      joined.waiters.push(waiter);
      return;
    }
    const request: BrowserPermissionRequest = {
      requestId: newRequestId(),
      origin,
      permission,
      requestedAt: new Date(deps.now()).toISOString(),
      platformNote: deps.platform === 'darwin' && (permission === 'camera' || permission === 'microphone') ? MAC_MEDIA_NOTE : null,
    };
    const entry: QueuedRequest = {
      request,
      waiters: [waiter],
      timer: setTimeout(() => void remove(entry), PERMISSION_REQUEST_TIMEOUT_MS),
    };
    entry.timer.unref?.();
    queue.push(entry);
    if (queue.length === 1) publishHead();
  };

  const onBindingCalled = async (event: { name: string; payload: string; executionContextId: number }) => {
    if (disposed || event.name !== PERMISSION_BINDING) return;
    let payload: unknown;
    try {
      payload = JSON.parse(event.payload);
    } catch {
      return;
    }
    const { id, permission } = (payload ?? {}) as { id?: unknown; permission?: unknown };
    if (typeof id !== 'string' || !isPermission(permission)) return;
    const waiter: Waiter = { id, contextId: event.executionContextId };
    // Never the payload's origin: the top-level origin is what Chromium keys grants by.
    const origin = originOf(tab.page.url());
    if (origin === null) return release([waiter]);
    try {
      const decided = await deps.decision(origin, permission);
      if (decided !== null) return release([waiter]);
    } catch (error) {
      deps.warn('[browser] permission decision read failed:', error);
    }
    enqueue(origin, permission, waiter);
  };

  const dismissAll = () => {
    for (const entry of [...queue]) remove(entry);
  };

  tab.cdp.on('Runtime.bindingCalled', (event) => void onBindingCalled(event as { name: string; payload: string; executionContextId: number }));
  // A new document in the main frame (not a same-document navigation) dismisses the queue.
  tab.cdp.on('Page.frameNavigated', (event) => {
    const frame = (event as { frame?: { parentId?: string } }).frame;
    if (frame && frame.parentId === undefined) dismissAll();
  });
  await tab.cdp.send('Runtime.enable');
  await tab.cdp.send('Page.enable');
  await tab.cdp.send('Runtime.addBinding', { name: PERMISSION_BINDING });
  await tab.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: shimSource(PERMISSION_BINDING, PERMISSION_RESOLVER),
    runImmediately: true,
  });

  return {
    answer: async (requestId, decision, remember) => {
      const entry = queue.find((candidate) => candidate.request.requestId === requestId);
      if (!entry) return false;
      if (decision !== 'dismiss') {
        await deps.record(entry.request.origin, entry.request.permission, decision, remember);
      }
      remove(entry);
      return true;
    },
    dispose: () => {
      disposed = true;
      for (const entry of queue) clearTimeout(entry.timer);
      queue.length = 0;
    },
  };
}
